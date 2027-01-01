// The web app's audio engine: the browser version of src-tauri/src/audio. It answers the
// same commands with the same state and speaks the same way to LiveKit, so people in the
// desktop app and in a browser hear each other in one room.

import { LocalAudioTrack, type Participant, type RemoteParticipant, type RemoteTrack, type RemoteTrackPublication, type Room, RoomEvent, Track } from "livekit-client";
import {
  AUDIO_DEVICES_CHANGED_EVENT, AUDIO_METER_CHANGED_EVENT, AUDIO_STATE_CHANGED_EVENT,
  type AudioInputDevice, type AudioMixerState, type AudioOutputDevice, type AudioPresetDefinition, type AudioPresetTarget, type AudioProcessorKind,
  type AudioSourceState, type AudioSourceType, type ProcessorChainState, type PublishedTrackMetadata, type PublishedTrackMetadataPatch, type RemoteAudioTrackState,
  type SoundCue, type SoundCueSettings, type WebRtcAudioProcessingSettings,
} from "@/lib/audio";
import { stripSidecarIdentity } from "@/lib/mediaIdentity";
import {
  BUILT_IN_PRESETS, describeSources, freshChain, healthFor, newLocalStrip, newRemoteStrip, newRemoteTrack, newSource, parseSourceMetadata, processor,
  publishedTrackFor, setParameter, SILENT, trackIdFromName,
} from "./audioModel";
import { emit, registerCommands } from "./bus";
import { CueGate, renderCue } from "./cues";
import { audioContext, CaptureStrip, readLevel, resumeAudio, TrackPlayer } from "./graph";
import { joined, reportTransportOf } from "./transport";
import { captureError, closeRoomQuietly, coalesced, lossFor, newRoom, onWatchingChanged, readJson, serial, waitUntilOpened, watching, writeJson } from "./shared";

const METER_MS = 120;
const VOLUME_KEY = "raven.web.outputVolume";
const REMEMBERED_KEY = "raven.web.rememberedVolumes";
const PRESETS_KEY = "raven.web.audioPresets";
const MUSIC_BITRATE = 128_000;
/** Everyone already in a room, and everyone back after a dropped connection, arrives without a sound. */
const QUIET_AFTER_CONNECT_MS = 2500;
const RETURNING_MS = 10_000;

const AUTO_TARGET_DB = -23;
const AUTO_DEADBAND_DB = 1.5;
const AUTO_STEP_DB = (1.5 * METER_MS) / 1000;
const AUTO_SPEECH_DB = -52;

/** LiveKit's grid-wide event for sound the browser will not play until a tap. */
export const AUDIO_BLOCKED_EVENT = "web-audio-blocked";

interface Remembered { gainDb: number }
interface Capture { strip: CaptureStrip; key: string; published: LocalAudioTrack | null; sending: MediaStreamTrack | null }

const savedVolume = readJson<number | null>(VOLUME_KEY, null);
const state: AudioMixerState = {
  localParticipantId: null, localSources: [], remoteTracks: [], remoteParticipants: [], trackEvents: [], autoLevel: { enabled: false },
  session: {
    connectionStatus: "disconnected", playbackStatus: "stopped", eligibleRemoteTrackCount: 0, activeRemoteTrackCount: 0, error: null, playbackError: null,
    outputDeviceName: null, outputFallback: false, outputMuted: false, deafenKeepsSatellites: false, outputVolumeDb: savedVolume ?? 0, outputVolumeSaved: savedVolume !== null,
    outputMeter: SILENT, connectionLost: null, publishRevoked: false, subscribeRevoked: false,
  },
};

let room: Room | null = null;
reportTransportOf(() => room);
let held = false;
let receiving = true;
let callActive = false;
let monitoring = false;
let sinkId: string | null = null;
let blocked = false;
let deafenedPeople: string[] = [];
let quietUntil = 0;
/** Microphone opened by the permission question itself, so the person is not asked twice. */
let primed: { stream: MediaStream; timer: number } | null = null;
const left = new Map<string, number>();
const captures = new Map<string, Capture>();
/** Sound that came with something else: a shared screen's track. */
const provided = new Map<string, MediaStreamTrack>();
const players = new Map<string, TrackPlayer>();
const publications = new Map<string, RemoteTrackPublication>();
const remembered = readJson<Record<string, Remembered>>(REMEMBERED_KEY, {});
let userPresets = readJson<AudioPresetDefinition[]>(PRESETS_KEY, []);
const gate = new CueGate();
const inOrder = serial();

const keyOf = (participantId: string, trackId: string) => `${participantId}/${trackId}`;
const rememberKey = (track: PublishedTrackMetadata) => `${track.participantId}/${track.sourceType}`;
const snapshot = () => structuredClone(state);
const changed = coalesced(() => void emit(AUDIO_STATE_CHANGED_EVENT, snapshot()));
/** Every mutating command ends here: tell the interface, and answer with the state. */
const answer = () => {
  changed();
  return snapshot();
};

// ---- looking things up -------------------------------------------------------------

function sourceOf(id: string): AudioSourceState {
  const source = state.localSources.find((entry) => entry.id === id);
  if (!source) throw new Error("That sound source is no longer there.");
  return source;
}

function remoteOf(participantId: string, trackId: string): RemoteAudioTrackState {
  const track = state.remoteTracks.find((entry) => entry.track.participantId === participantId && entry.track.trackId === trackId);
  if (!track) throw new Error("That person’s sound is no longer there.");
  return track;
}

/** Both lists the interface reads are one set of tracks. */
function regroup() {
  const people = new Map<string, AudioMixerState["remoteParticipants"][number]>();
  for (const entry of state.remoteTracks) {
    const { participantId } = entry.track;
    const person = people.get(participantId) ?? { participantId, displayName: room?.remoteParticipants.get(`${participantId}#audio`)?.name || null, tracks: [] };
    person.tracks.push(entry);
    people.set(participantId, person);
  }
  state.remoteParticipants = [...people.values()];
  state.session.eligibleRemoteTrackCount = state.remoteTracks.length;
  state.session.activeRemoteTrackCount = players.size;
}

// ---- hearing others ----------------------------------------------------------------

function applyPlayer(entry: RemoteAudioTrackState) {
  const player = players.get(keyOf(entry.track.participantId, entry.track.trackId));
  if (!player) return;
  const strip = entry.receiverChannelStrip;
  const satellite = entry.track.sourceType !== "microphone";
  const deafened = state.session.outputMuted && !(state.session.deafenKeepsSatellites && satellite);
  player.apply({ gainDb: strip.gainDb + state.session.outputVolumeDb, silent: strip.mute.muted || deafened, chain: strip.processorChain, ceilingDb: strip.safetyLimiterCeilingDb });
}
const applyAllPlayers = () => state.remoteTracks.forEach(applyPlayer);

function setBlocked(next: boolean) {
  if (blocked === next) return;
  blocked = next;
  state.session.playbackStatus = next ? "error" : players.size ? "running" : "stopped";
  state.session.playbackError = next ? "Your browser is waiting for a tap before it plays sound." : null;
  void emit(AUDIO_BLOCKED_EVENT, next);
  changed();
}

/** Starts sound the browser held back. Needs a tap when that is why. */
export async function startAudio() {
  setBlocked(false);
  await resumeAudio();
  await Promise.all([...players.values()].map((player) => player.play()));
}

/** What a publication is, if it is another person's Raven sound. */
function describe(publication: RemoteTrackPublication, participant: RemoteParticipant): PublishedTrackMetadata | null {
  const trackId = trackIdFromName(publication.trackName);
  const participantId = stripSidecarIdentity(participant.identity);
  if (!trackId || publication.kind !== Track.Kind.Audio || participantId === state.localParticipantId) return null;
  const shared = parseSourceMetadata(participant.metadata).get(trackId);
  const sourceType: AudioSourceType = shared?.sourceType ?? (publication.source === Track.Source.ScreenShareAudio ? "screenAudio" : "microphone");
  const now = String(Date.now());
  return {
    trackId, sourceId: trackId, participantId, kind: "audio", sourceType, displayName: shared?.displayName || participant.name || "Someone", deviceName: shared?.deviceName ?? null,
    appName: shared?.appName ?? null, appExeName: shared?.appExeName ?? null, appIconDataUrl: shared?.appIconDataUrl ?? null, controllable: true, defaultGainDb: 0,
    muted: publication.isMuted, codec: null, encoding: null, createdAt: now, updatedAt: now, webrtcTrackId: publication.trackName,
  };
}

function wants(publication: RemoteTrackPublication, participant: RemoteParticipant) {
  const track = describe(publication, participant);
  if (!track || !receiving || held) return false;
  const ofShare = publication.source === Track.Source.ScreenShareAudio || parseSourceMetadata(participant.metadata).get(track.trackId)?.screenShare === true;
  return !ofShare || watching.has(track.participantId);
}

function reconcileRemote() {
  for (const participant of room?.remoteParticipants.values() ?? []) {
    for (const publication of participant.trackPublications.values()) {
      const wanted = wants(publication, participant);
      if (publication.isDesired !== wanted) publication.setSubscribed(wanted);
    }
  }
}
onWatchingChanged(reconcileRemote);

function onSubscribed(track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) {
  const metadata = describe(publication, participant);
  if (!metadata || track.kind !== Track.Kind.Audio) return;
  const key = keyOf(metadata.participantId, metadata.trackId);
  players.get(key)?.dispose();
  const player = new TrackPlayer(track.mediaStreamTrack, () => setBlocked(true));
  if (sinkId) void player.setSink(sinkId);
  players.set(key, player);
  publications.set(key, publication);
  let entry = state.remoteTracks.find((candidate) => keyOf(candidate.track.participantId, candidate.track.trackId) === key);
  if (!entry) {
    entry = newRemoteTrack(metadata);
    entry.receiverChannelStrip.gainDb = remembered[rememberKey(metadata)]?.gainDb ?? 0;
    if (state.autoLevel.enabled && metadata.sourceType === "microphone") entry.receiverChannelStrip.autoLevel.status = "listening";
    state.remoteTracks.push(entry);
  } else entry.track = metadata;
  entry.subscribed = true;
  entry.subscriptionStatus = "subscribed";
  state.session.playbackStatus = blocked ? "error" : "running";
  applyPlayer(entry);
  regroup();
  changed();
}

function dropRemote(participantId: string, trackId: string) {
  const key = keyOf(participantId, trackId);
  players.get(key)?.dispose();
  players.delete(key);
  publications.delete(key);
  state.remoteTracks = state.remoteTracks.filter((entry) => keyOf(entry.track.participantId, entry.track.trackId) !== key);
  if (players.size === 0) setBlocked(false);
  regroup();
  changed();
}

function refreshMetadata(participant: Participant) {
  const shared = parseSourceMetadata(participant.metadata);
  const participantId = stripSidecarIdentity(participant.identity);
  for (const { track } of state.remoteTracks) {
    const described = track.participantId === participantId ? shared.get(track.trackId) : undefined;
    if (described) Object.assign(track, { sourceType: described.sourceType, displayName: described.displayName || track.displayName, deviceName: described.deviceName, appName: described.appName, appExeName: described.appExeName, appIconDataUrl: described.appIconDataUrl });
  }
  reconcileRemote();
  regroup();
  changed();
}

/** Refuses your sound to the connections of anyone a moderator deafened, as every client does. */
function applyDeafenedPeople() {
  if (!room || held) return;
  if (deafenedPeople.length === 0) return room.localParticipant.setTrackSubscriptionPermissions(true, []);
  const allowed = [...room.remoteParticipants.values()].filter((participant) => !deafenedPeople.includes(stripSidecarIdentity(participant.identity)));
  room.localParticipant.setTrackSubscriptionPermissions(false, allowed.map((participant) => ({ participantIdentity: participant.identity, allowAll: true })));
}

// ---- your own sound ----------------------------------------------------------------

const microphoneConstraints = (source: AudioSourceState): MediaTrackConstraints => {
  const { echoCancellation, noiseSuppression, autoGainControl } = source.channelStrip.webrtcProcessing;
  return { echoCancellation, noiseSuppression: noiseSuppression !== "off", autoGainControl, channelCount: 1, ...(source.captureDeviceId ? { deviceId: { ideal: source.captureDeviceId } } : {}) };
};

/** Asks for the microphone and keeps it open for a moment, for the call that asked. */
export async function primeMicrophone(): Promise<boolean> {
  if ([...captures.values()].some(({ strip }) => strip.raw.readyState === "live") || primed) return true;
  try {
    const source = state.localSources.find((entry) => entry.sourceType === "microphone");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: source ? microphoneConstraints(source) : true });
    primed = { stream, timer: window.setTimeout(releasePrimed, 15_000) };
    void emit(AUDIO_DEVICES_CHANGED_EVENT);
    return true;
  } catch {
    return false;
  }
}
function releasePrimed() {
  if (!primed) return;
  window.clearTimeout(primed.timer);
  primed.stream.getTracks().forEach((track) => track.stop());
  primed = null;
}

async function openCapture(source: AudioSourceState): Promise<MediaStreamTrack> {
  const own = provided.get(source.id);
  if (own) return own;
  if (source.sourceType !== "microphone") throw new Error("Only the desktop app can share an app’s sound.");
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser can’t use a microphone here. Open Raven over https.");
  if (primed && !source.captureDeviceId) {
    const track = primed.stream.getAudioTracks()[0];
    window.clearTimeout(primed.timer);
    primed = null;
    if (track?.readyState === "live") return track;
  }
  releasePrimed();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(source) });
  return stream.getAudioTracks()[0]!;
}

function setRuntime(source: AudioSourceState, patch: Partial<AudioSourceState["runtime"]>) {
  source.runtime = { ...source.runtime, updatedAt: String(Date.now()), ...patch };
}

async function startCapture(source: AudioSourceState, key: string) {
  setRuntime(source, { status: "starting", error: null });
  changed();
  const track = await openCapture(source);
  const settings = track.getSettings();
  const previous = captures.get(source.id);
  const strip = new CaptureStrip(track);
  captures.set(source.id, { strip, key, published: previous?.published ?? null, sending: previous?.sending ?? null });
  // The browser ends a microphone when a phone call takes it or the device is unplugged.
  track.addEventListener("ended", () => {
    if (captures.get(source.id)?.strip !== strip) return;
    captures.get(source.id)!.key = "";
    setRuntime(source, { status: "error", error: "Your microphone stopped. Raven opens it again when you come back." });
    changed();
    if (document.visibilityState === "visible") void reconcileLocal();
  });
  const wanted = source.channelStrip.webrtcProcessing.noiseSuppression;
  setRuntime(source, {
    status: "running", sampleRate: settings.sampleRate ?? null, channelCount: settings.channelCount ?? 1, deviceId: settings.deviceId ?? null, deviceName: track.label || null,
    fallbackDevice: Boolean(source.captureDeviceId && settings.deviceId && settings.deviceId !== source.captureDeviceId),
    // Strong and Studio run in the desktop app. Here the browser's own suppression stands in, and says so.
    noiseSuppression: source.sourceType === "microphone" ? { active: wanted === "off" ? "off" : "standard", fallback: wanted === "strong" || wanted === "studio" ? "notAvailable" : null } : null,
  });
  await sendCapture(source);
  // The new track is in place before the old one is let go.
  previous?.strip.dispose();
  void emit(AUDIO_DEVICES_CHANGED_EVENT);
}

/** Puts the right track on the wire: the raw microphone, or its processed version. */
async function sendCapture(source: AudioSourceState) {
  const capture = captures.get(source.id);
  if (!capture) return;
  const next = capture.strip.output({ gainDb: source.channelStrip.gainDb, chain: source.channelStrip.processorChain });
  if (next !== capture.strip.raw) await resumeAudio();
  if (capture.published && capture.sending !== next) {
    await capture.published.replaceTrack(next, true);
    next.enabled = !source.channelStrip.mute.muted;
  }
  capture.sending = next;
  capture.strip.raw.enabled = !source.channelStrip.mute.muted;
}

function stopCapture(source: AudioSourceState) {
  captures.get(source.id)?.strip.dispose();
  captures.delete(source.id);
  setRuntime(source, { status: "inactive", error: null, noiseSuppression: null });
  source.channelStrip.meter = SILENT;
}

async function unpublish(capture: Capture) {
  const track = capture.published;
  capture.published = null;
  if (track && room) await room.localParticipant.unpublishTrack(track, false).catch(() => undefined);
}

async function publish(source: AudioSourceState, capture: Capture) {
  if (!room || !capture.sending) return;
  const shared = source.sourceType !== "microphone";
  const track = new LocalAudioTrack(capture.sending, undefined, true);
  const { muted } = source.channelStrip.mute;
  if (muted) await track.mute();
  await room.localParticipant.publishTrack(track, {
    name: `raven-audio-${source.publishedTrack!.trackId}`, source: shared ? Track.Source.ScreenShareAudio : Track.Source.Microphone,
    // Shared sound keeps a music bitrate and never pauses; a voice may.
    dtx: !shared, red: !shared, stopMicTrackOnMute: false, ...(shared ? { audioPreset: { maxBitrate: MUSIC_BITRATE } } : {}),
  });
  capture.published = track;
}

const canPublish = () => Boolean(room && !held && room.state === "connected" && room.localParticipant.permissions?.canPublish !== false);

let sharedMetadata = "";
async function shareMetadata() {
  if (!canPublish()) return;
  const shares = new Set(state.localSources.filter((source) => source.sourceType === "screenAudio").map((source) => source.id));
  const metadata = describeSources(state.localSources, shares);
  if (metadata === sharedMetadata) return;
  sharedMetadata = metadata;
  await room!.localParticipant.setMetadata(metadata).catch(() => { sharedMetadata = ""; });
}

/** Brings devices and published tracks in line with what was asked for. */
function reconcileLocal(): Promise<void> {
  return inOrder(async () => {
    for (const source of [...state.localSources]) {
      const run = source.enabled && (callActive || (monitoring && source.sourceType === "microphone")) && (!room || held || room.localParticipant.permissions?.canPublish !== false);
      const key = JSON.stringify([source.captureDeviceId, source.channelStrip.webrtcProcessing]);
      try {
        const capture = captures.get(source.id);
        // Not opened before it is wanted: an unpublished microphone in a call stays closed.
        if (!run || (!source.publishing && !monitoring)) {
          if (capture) {
            await unpublish(capture);
            stopCapture(source);
          }
          continue;
        }
        // A microphone that has ended sends silence and never says so again.
        const ended = source.sourceType === "microphone" && capture?.strip.raw.readyState === "ended";
        if (!capture || ended || capture.key !== key) await startCapture(source, key);
        const current = captures.get(source.id);
        if (!current) continue;
        if (source.publishing && callActive && canPublish()) {
          // Listeners learn what the track is before it arrives.
          await shareMetadata();
          if (!current.published) await publish(source, current);
          // Muted or unmuted while it was going up.
          const { muted } = source.channelStrip.mute;
          const sent = current.published as LocalAudioTrack | null;
          if (sent && sent.isMuted !== muted) await (muted ? sent.mute() : sent.unmute());
        } else if (!source.publishing && current.published) await unpublish(current);
      } catch (error) {
        setRuntime(source, { status: "error", error: captureError(error, "microphone").message });
      }
    }
    await shareMetadata();
    changed();
  });
}

/** A shared screen's sound. The video engine owns when it ends. */
export function addSharedSound(displayName: string, track: MediaStreamTrack): string {
  const source = newSource(state.localParticipantId ?? "", "screenAudio", displayName, null);
  provided.set(source.id, track);
  source.publishing = true;
  source.publishedTrack = publishedTrackFor(source);
  state.localSources.push(source);
  changed();
  void reconcileLocal();
  return source.id;
}

export async function removeSource(id: string) {
  const source = state.localSources.find((entry) => entry.id === id);
  if (!source) return;
  await inOrder(async () => {
    const capture = captures.get(id);
    if (capture) {
      await unpublish(capture);
      stopCapture(source);
    }
    provided.delete(id);
    state.localSources = state.localSources.filter((entry) => entry.id !== id);
  });
  await inOrder(shareMetadata);
  changed();
}

// ---- the room ----------------------------------------------------------------------

function reflectPermissions() {
  const permissions = room?.localParticipant.permissions;
  state.session.publishRevoked = Boolean(!held && permissions && !permissions.canPublish);
  state.session.subscribeRevoked = Boolean(!held && permissions && !permissions.canSubscribe);
}

function forgetRoom() {
  for (const player of players.values()) player.dispose();
  players.clear();
  publications.clear();
  state.remoteTracks = [];
  for (const capture of captures.values()) capture.published = null;
  sharedMetadata = "";
  regroup();
}

async function closeRoom() {
  const previous = room;
  room = null;
  held = false;
  if (previous) await closeRoomQuietly(previous);
  forgetRoom();
}

async function connect(url: string, token: string, hold: boolean) {
  await closeRoom();
  const next = newRoom({ adaptiveStream: false, dynacast: false, webAudioMix: false });
  room = next;
  held = hold;
  receiving = true;
  Object.assign(state.session, { connectionStatus: "connecting", connectionLost: null, error: null, publishRevoked: false, subscribeRevoked: false });
  changed();
  const mine = () => room === next;
  next
    .on(RoomEvent.TrackPublished, () => mine() && reconcileRemote())
    .on(RoomEvent.TrackSubscribed, (track, publication, participant) => mine() && onSubscribed(track, publication, participant))
    .on(RoomEvent.TrackUnsubscribed, (_track, publication, participant) => {
      const trackId = trackIdFromName(publication.trackName);
      if (mine() && trackId) dropRemote(stripSidecarIdentity(participant.identity), trackId);
    })
    .on(RoomEvent.TrackSubscriptionFailed, () => mine() && window.setTimeout(reconcileRemote, 1000))
    .on(RoomEvent.TrackMuted, (publication, participant) => setRemoteMuted(publication.trackName, participant, true))
    .on(RoomEvent.TrackUnmuted, (publication, participant) => setRemoteMuted(publication.trackName, participant, false))
    .on(RoomEvent.ParticipantMetadataChanged, (_previous, participant) => mine() && !participant.isLocal && refreshMetadata(participant))
    .on(RoomEvent.ParticipantPermissionsChanged, (_previous, participant) => {
      if (!mine() || !participant.isLocal) return;
      reflectPermissions();
      if (state.session.publishRevoked) for (const source of state.localSources) source.channelStrip.mute = { muted: true, mutedByUser: source.channelStrip.mute.mutedByUser };
      reconcileRemote();
      changed();
      void reconcileLocal();
    })
    .on(RoomEvent.ParticipantConnected, (participant) => {
      if (!mine()) return;
      applyDeafenedPeople();
      reconcileRemote();
      if (!participant.identity.endsWith("#audio")) return;
      const now = Date.now();
      const returning = now - (left.get(participant.identity) ?? 0) < RETURNING_MS;
      if (now > quietUntil && !returning) playCue("personJoined");
    })
    .on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (!mine() || !participant.identity.endsWith("#audio")) return;
      left.set(participant.identity, Date.now());
      if (Date.now() > quietUntil) playCue("personLeft");
    })
    .on(RoomEvent.Reconnecting, () => {
      if (!mine()) return;
      state.session.connectionStatus = "reconnecting";
      changed();
    })
    .on(RoomEvent.Reconnected, () => {
      if (!mine()) return;
      quietUntil = Date.now() + QUIET_AFTER_CONNECT_MS;
      state.session.connectionStatus = "connected";
      reconcileRemote();
      applyDeafenedPeople();
      sharedMetadata = "";
      changed();
      void reconcileLocal();
    })
    .on(RoomEvent.Disconnected, (reason) => {
      if (!mine()) return;
      const loss = lossFor(reason);
      room = null;
      held = false;
      forgetRoom();
      Object.assign(state.session, { connectionStatus: "error", connectionLost: { reason: loss.reason, recoverable: loss.recoverable }, error: loss.message, playbackStatus: "stopped" });
      changed();
    });
  try {
    await next.connect(url, token, { autoSubscribe: false });
    await joined(next);
  } catch (error) {
    if (mine()) {
      await closeRoom();
      Object.assign(state.session, { connectionStatus: "disconnected", error: null });
      changed();
    }
    throw new Error(error instanceof Error && error.message ? `Couldn’t reach the call: ${error.message}` : "Couldn’t reach the call.");
  }
  if (!mine()) throw new Error("The call was left while it was connecting.");
  quietUntil = Date.now() + QUIET_AFTER_CONNECT_MS;
  state.localParticipantId = stripSidecarIdentity(next.localParticipant.identity);
  for (const source of state.localSources) {
    source.ownerId = state.localParticipantId;
    if (source.publishedTrack) source.publishedTrack.participantId = state.localParticipantId;
  }
  state.session.connectionStatus = "connected";
  reflectPermissions();
  if (!held) await opened();
}

async function opened() {
  held = false;
  quietUntil = Date.now() + QUIET_AFTER_CONNECT_MS;
  reflectPermissions();
  applyDeafenedPeople();
  reconcileRemote();
  await reconcileLocal();
}

function setRemoteMuted(trackName: string, participant: Participant, muted: boolean) {
  const trackId = trackIdFromName(trackName);
  const entry = state.remoteTracks.find((candidate) => candidate.track.trackId === trackId && candidate.track.participantId === stripSidecarIdentity(participant.identity));
  if (!entry) return;
  entry.track.muted = muted;
  changed();
}

// ---- levels ------------------------------------------------------------------------

function autoLevel(entry: RemoteAudioTrackState, rmsDb: number) {
  const { autoLevel: level } = entry.receiverChannelStrip;
  if (!state.autoLevel.enabled || entry.track.sourceType !== "microphone" || level.status === "manual") return;
  if (rmsDb > AUTO_SPEECH_DB) level.speechLoudnessDb = level.speechLoudnessDb === null ? rmsDb : level.speechLoudnessDb + (rmsDb - level.speechLoudnessDb) * 0.04;
  if (level.speechLoudnessDb === null) return;
  const wanted = AUTO_TARGET_DB - level.speechLoudnessDb;
  const target = Math.min(12, Math.max(-24, wanted));
  const distance = target - entry.receiverChannelStrip.gainDb;
  const status = Math.abs(distance) > AUTO_DEADBAND_DB ? "adjusting" : target === wanted ? "leveled" : "atLimit";
  if (status === "adjusting" && rmsDb > AUTO_SPEECH_DB) {
    entry.receiverChannelStrip.gainDb += Math.sign(distance) * Math.min(Math.abs(distance), AUTO_STEP_DB);
    applyPlayer(entry);
    changed();
  }
  if (level.status !== status) {
    level.status = status;
    changed();
  }
}

window.setInterval(() => {
  if (captures.size === 0 && players.size === 0) return;
  if (document.visibilityState !== "visible") return;
  for (const source of state.localSources) {
    const capture = captures.get(source.id);
    if (!capture) continue;
    const { gainDb, mute, safetyLimiterCeilingDb } = source.channelStrip;
    const before = readLevel(capture.strip.analyser);
    const meter = mute.muted ? SILENT : readLevel(capture.strip.analyser, gainDb);
    source.channelStrip.meter = meter;
    source.channelStrip.health = healthFor(meter, safetyLimiterCeilingDb);
    void emit(AUDIO_METER_CHANGED_EVENT, { sourceId: source.id, participantId: null, trackId: null, meter, health: source.channelStrip.health, inputMeter: mute.muted ? before : null });
  }
  let loudest = SILENT;
  for (const entry of state.remoteTracks) {
    const player = players.get(keyOf(entry.track.participantId, entry.track.trackId));
    if (!player) continue;
    const strip = entry.receiverChannelStrip;
    const inputMeter = readLevel(player.analyser);
    const silent = strip.mute.muted || entry.track.muted;
    const meter = silent ? SILENT : readLevel(player.analyser, strip.gainDb);
    strip.meter = meter;
    strip.health = healthFor(meter, strip.safetyLimiterCeilingDb);
    if (meter.peakDb > loudest.peakDb) loudest = meter;
    void emit(AUDIO_METER_CHANGED_EVENT, { sourceId: null, participantId: entry.track.participantId, trackId: entry.track.trackId, meter, health: strip.health, inputMeter });
    autoLevel(entry, inputMeter.rmsDb);
  }
  state.session.outputMeter = state.session.outputMuted ? SILENT : loudest;
  void emit(AUDIO_METER_CHANGED_EVENT, { sourceId: null, participantId: null, trackId: null, meter: state.session.outputMeter, health: null, output: true });
}, METER_MS);

// ---- short sounds ------------------------------------------------------------------

function sound(cue: SoundCue, gain: number) {
  const ctx = audioContext();
  const play = () => {
    const rendered = renderCue(cue, ctx.sampleRate, gain);
    const buffer = ctx.createBuffer(1, rendered.length, ctx.sampleRate);
    buffer.copyToChannel(rendered, 0);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    node.start();
  };
  // A sound held back by the browser is dropped, not saved up for the next tap.
  if (ctx.state === "running") play();
  else void Promise.race([resumeAudio(), new Promise((resolve) => window.setTimeout(resolve, 300))]).then(() => ctx.state === "running" && play());
}

export function playCue(cue: SoundCue) {
  const gain = gate.admit(cue, Date.now(), state.session.outputMuted, callActive);
  if (gain !== null) sound(cue, gain);
}

// ---- devices -----------------------------------------------------------------------

async function devices(kind: MediaDeviceKind) {
  return (await navigator.mediaDevices?.enumerateDevices().catch(() => []) ?? []).filter((device) => device.kind === kind && device.deviceId);
}
const described = { sampleRate: null, channelCount: null, format: "f32" as const };

async function inputDevices(): Promise<AudioInputDevice[]> {
  const found = await devices("audioinput");
  // Names come only with permission. Until then there is one honest entry.
  if (!found.some((device) => device.label)) return [{ deviceId: "", name: "Default microphone", isDefault: true, ...described }];
  return found.filter((device) => device.deviceId !== "communications").map((device, index) => ({ deviceId: device.deviceId, name: device.label || `Microphone ${index + 1}`, isDefault: device.deviceId === "default" || (index === 0 && !found.some((entry) => entry.deviceId === "default")), ...described }));
}

const canChooseOutput = () => typeof (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId === "function";

async function outputDevices(): Promise<AudioOutputDevice[]> {
  const found = canChooseOutput() ? (await devices("audiooutput")).filter((device) => device.label && device.deviceId !== "communications") : [];
  if (found.length === 0) return [{ deviceId: "default", name: matchMedia("(pointer: coarse)").matches ? "Chosen by your phone" : "System default", isDefault: true, ...described }];
  return found.map((device) => ({ deviceId: device.deviceId, name: device.label, isDefault: device.deviceId === "default", ...described }));
}

async function setOutput(deviceId: string | null) {
  sinkId = deviceId || null;
  const list = await outputDevices();
  const chosen = list.find((device) => device.deviceId === (sinkId ?? "default")) ?? null;
  if (canChooseOutput()) {
    await Promise.all([...players.values()].map((player) => player.setSink(sinkId ?? "")));
    await (audioContext() as AudioContext & { setSinkId?: (id: string) => Promise<void> }).setSinkId?.(sinkId === "default" ? "" : sinkId ?? "").catch(() => undefined);
  }
  state.session.outputDeviceName = chosen?.name ?? null;
  changed();
  return chosen;
}

navigator.mediaDevices?.addEventListener?.("devicechange", () => void emit(AUDIO_DEVICES_CHANGED_EVENT));

/** Back in front: iOS may have suspended sound and taken the microphone in the meantime. */
function returned() {
  if (document.visibilityState !== "visible") return;
  if (!callActive) return;
  void startAudio();
  void reconcileLocal();
}
document.addEventListener("visibilitychange", returned);
window.addEventListener("pageshow", returned);
// The first tap anywhere unlocks sound, so a knock can be heard later.
window.addEventListener("pointerdown", () => {
  void audioContext();
  void (blocked ? startAudio() : resumeAudio());
}, { passive: true });

// ---- totals ------------------------------------------------------------------------

async function totals() {
  const result = { sentBytes: 0, receivedBytes: 0, sentPackets: 0, sentPacketsLost: 0, sentRoundTripMs: null as number | null, sentJitterMs: null as number | null, roundTripMs: null as number | null, connectionQuality: null as string | null };
  const quality = room?.localParticipant.connectionQuality;
  if (quality && quality !== "unknown") result.connectionQuality = quality;
  const reports = await Promise.all([...[...captures.values()].map((capture) => capture.published?.getRTCStatsReport()), ...[...publications.values()].map((publication) => publication.track?.getRTCStatsReport())]);
  for (const report of reports) {
    report?.forEach((entry: Record<string, unknown>) => {
      const number = (name: string) => (typeof entry[name] === "number" ? (entry[name] as number) : 0);
      if (entry.type === "outbound-rtp") {
        result.sentBytes += number("bytesSent");
        result.sentPackets += number("packetsSent");
      } else if (entry.type === "inbound-rtp") result.receivedBytes += number("bytesReceived");
      else if (entry.type === "remote-inbound-rtp") {
        result.sentPacketsLost += Math.max(0, number("packetsLost"));
        if (typeof entry.roundTripTime === "number") result.sentRoundTripMs = Math.max(result.sentRoundTripMs ?? 0, entry.roundTripTime * 1000);
        if (typeof entry.jitter === "number") result.sentJitterMs = Math.max(result.sentJitterMs ?? 0, entry.jitter * 1000);
      } else if (entry.type === "candidate-pair" && entry.nominated && typeof entry.currentRoundTripTime === "number") result.roundTripMs = entry.currentRoundTripTime * 1000;
    });
  }
  return result;
}

// ---- commands ----------------------------------------------------------------------

type Remote = { remoteParticipantId: string; remoteTrackId: string };
const clampGain = (db: number) => Math.min(12, Math.max(-90, db));
const allPresets = () => [...BUILT_IN_PRESETS, ...userPresets].map((entry) => structuredClone(entry));
const presetOf = (presetId: string) => {
  const found = allPresets().find((entry) => entry.presetId === presetId);
  if (!found) throw new Error("That preset is no longer there.");
  return found;
};

async function local(sourceId: string, change: (source: AudioSourceState) => void) {
  const source = sourceOf(sourceId);
  change(source);
  await inOrder(() => sendCapture(source));
  return answer();
}
function remote({ remoteParticipantId, remoteTrackId }: Remote, change: (entry: RemoteAudioTrackState) => void) {
  const entry = remoteOf(remoteParticipantId, remoteTrackId);
  change(entry);
  applyPlayer(entry);
  return answer();
}
const inChain = (chain: ProcessorChainState, processorId: string) => {
  const found = chain.processors.find((entry) => entry.id === processorId);
  if (!found) throw new Error("That effect is no longer there.");
  return found;
};
const without = (chain: ProcessorChainState, processorId: string) => { chain.processors = chain.processors.filter((entry) => entry.id !== processorId); };
const reorder = (chain: ProcessorChainState, ids: string[]) => { chain.processors = [...chain.processors].sort((left, right) => ids.indexOf(left.id) - ids.indexOf(right.id)); };
function savePreset(name: string, description: string, target: AudioPresetTarget, strip: { gainDb: number; mute: { muted: boolean }; processorChain: ProcessorChainState }) {
  const now = String(Date.now());
  userPresets = [...userPresets, { presetId: crypto.randomUUID(), name, description, target, gainDb: strip.gainDb, muted: false, processorChain: structuredClone(strip.processorChain), builtIn: false, userCreated: true, createdAt: now, updatedAt: now }];
  writeJson(PRESETS_KEY, userPresets);
  return allPresets();
}

registerCommands({
  audio_get_state: snapshot,
  audio_get_capabilities: () => ({
    os: "web", issues: [], supportedSourceTypes: ["microphone"], supportsMicrophone: Boolean(navigator.mediaDevices?.getUserMedia), supportsMonitoring: true, supportsSystemAudio: false,
    supportsAppAudio: false, supportsScreenAudio: false, supportsTestTone: false, supportsInputDevices: true, supportsOutputDevices: canChooseOutput(), supportsAppAudioProcessList: false,
  }),
  audio_get_network_totals: totals,
  audio_connect_room: async ({ url, token, held: hold }: { url: string; token: string; held?: boolean }) => {
    await connect(url, token, Boolean(hold));
    return answer();
  },
  audio_open_entry: async () => {
    if (!room) throw new Error("The call is not connected.");
    if (held) {
      await waitUntilOpened(room);
      await opened();
    }
    return answer();
  },
  audio_disconnect_room: async () => {
    await closeRoom();
    setBlocked(false);
    Object.assign(state.session, { connectionStatus: "disconnected", connectionLost: null, error: null, playbackStatus: "stopped", publishRevoked: false, subscribeRevoked: false });
    return answer();
  },
  audio_set_call_active: async ({ active }: { active: boolean }) => {
    callActive = active;
    if (!active) {
      deafenedPeople = [];
      releasePrimed();
    }
    await reconcileLocal();
    return answer();
  },
  audio_set_monitoring: async ({ enabled }: { enabled: boolean }) => {
    monitoring = enabled;
    await reconcileLocal();
    return answer();
  },
  audio_set_deafened_people: ({ userIds }: { userIds: string[] }) => {
    deafenedPeople = userIds;
    applyDeafenedPeople();
  },
  audio_get_channel_health: ({ sourceId, remoteParticipantId, remoteTrackId }: { sourceId: string | null; remoteParticipantId: string | null; remoteTrackId: string | null }) =>
    structuredClone(sourceId ? sourceOf(sourceId).channelStrip.health : remoteOf(remoteParticipantId ?? "", remoteTrackId ?? "").receiverChannelStrip.health),
  audio_list_input_devices: inputDevices,
  audio_list_output_devices: outputDevices,
  audio_get_selected_output_device: async () => (await outputDevices()).find((device) => device.deviceId === (sinkId ?? "default")) ?? null,
  audio_set_output_device: ({ deviceId }: { deviceId: string | null }) => setOutput(deviceId),
  audio_test_output_device: () => sound("entryHeadsUp", 0.5),
  audio_set_output_muted: ({ muted }: { muted: boolean }) => {
    state.session.outputMuted = muted;
    applyAllPlayers();
    return answer();
  },
  audio_set_output_volume: ({ volumeDb, persist }: { volumeDb: number; persist?: boolean }) => {
    state.session.outputVolumeDb = Math.min(6, Math.max(-40, volumeDb));
    if (persist !== false) {
      state.session.outputVolumeSaved = true;
      writeJson(VOLUME_KEY, state.session.outputVolumeDb);
    }
    applyAllPlayers();
    return answer();
  },
  audio_play_ui_sound: () => playCue("entryHeadsUp"),
  audio_play_sound_cue: ({ cue }: { cue: SoundCue }) => playCue(cue),
  audio_preview_sound_cue: ({ cue, volume }: { cue: SoundCue; volume: number }) => sound(cue, volume * volume),
  audio_set_sound_cue_settings: ({ settings }: { settings: SoundCueSettings }) => { gate.settings = { ...gate.settings, ...settings }; },
  audio_set_headset_call_mode: () => undefined,
  audio_set_deafen_keeps_satellites: ({ keep }: { keep: boolean }) => {
    state.session.deafenKeepsSatellites = keep;
    applyAllPlayers();
    return answer();
  },
  audio_set_remote_audio_receiving: ({ enabled }: { enabled: boolean }) => {
    receiving = enabled;
    reconcileRemote();
    return answer();
  },
  audio_list_app_audio_sources: () => [],

  audio_list_presets: allPresets,
  audio_apply_preset_to_local_channel: ({ sourceId, presetId }: { sourceId: string; presetId: string }) => local(sourceId, ({ channelStrip }) => {
    const chosen = presetOf(presetId);
    Object.assign(channelStrip, { gainDb: chosen.gainDb, presetId, preset: "custom", processorChain: freshChain(chosen) });
  }),
  audio_apply_preset_to_remote_track: ({ presetId, ...target }: Remote & { presetId: string }) => remote(target, ({ receiverChannelStrip }) => {
    const chosen = presetOf(presetId);
    Object.assign(receiverChannelStrip, { gainDb: chosen.gainDb, presetId, preset: "custom", processorChain: freshChain(chosen) });
  }),
  audio_save_local_channel_as_preset: ({ sourceId, name, description, target }: { sourceId: string; name: string; description: string; target: AudioPresetTarget }) => savePreset(name, description, target, sourceOf(sourceId).channelStrip),
  audio_save_remote_track_as_preset: ({ remoteParticipantId, remoteTrackId, name, description, target }: Remote & { name: string; description: string; target: AudioPresetTarget }) => savePreset(name, description, target, remoteOf(remoteParticipantId, remoteTrackId).receiverChannelStrip),
  audio_delete_user_preset: ({ presetId }: { presetId: string }) => {
    userPresets = userPresets.filter((entry) => entry.presetId !== presetId);
    writeJson(PRESETS_KEY, userPresets);
    return allPresets();
  },
  audio_rename_user_preset: ({ presetId, name }: { presetId: string; name: string }) => {
    userPresets = userPresets.map((entry) => (entry.presetId === presetId ? { ...entry, name, updatedAt: String(Date.now()) } : entry));
    writeJson(PRESETS_KEY, userPresets);
    return allPresets();
  },

  audio_add_local_source: async ({ sourceType, displayName, captureDeviceId }: { sourceType: AudioSourceType; displayName: string; captureDeviceId: string | null }) => {
    if (sourceType !== "microphone") throw new Error("Only the desktop app can share an app’s or the computer’s sound.");
    state.localSources.push(newSource(state.localParticipantId ?? "", sourceType, displayName, captureDeviceId));
    return answer();
  },
  audio_remove_local_source: async ({ sourceId }: { sourceId: string }) => {
    await removeSource(sourceId);
    return answer();
  },
  audio_rename_local_source: async ({ sourceId, displayName }: { sourceId: string; displayName: string }) => {
    const source = sourceOf(sourceId);
    source.displayName = displayName;
    if (source.publishedTrack) source.publishedTrack.displayName = displayName;
    await inOrder(shareMetadata);
    return answer();
  },
  audio_set_local_source_enabled: async ({ sourceId, enabled }: { sourceId: string; enabled: boolean }) => {
    sourceOf(sourceId).enabled = enabled;
    await reconcileLocal();
    return answer();
  },
  audio_set_local_source_capture_device: async ({ sourceId, captureDeviceId }: { sourceId: string; captureDeviceId: string | null }) => {
    sourceOf(sourceId).captureDeviceId = captureDeviceId && captureDeviceId !== "default" ? captureDeviceId : null;
    await reconcileLocal();
    return answer();
  },
  audio_set_local_channel_gain: ({ sourceId, gainDb }: { sourceId: string; gainDb: number }) => local(sourceId, ({ channelStrip }) => { channelStrip.gainDb = clampGain(gainDb); }),
  audio_set_local_channel_mute: async ({ sourceId, muted }: { sourceId: string; muted: boolean }) => {
    const source = sourceOf(sourceId);
    if (!muted && state.session.publishRevoked) throw new Error("A moderator muted you in this call.");
    source.channelStrip.mute = { muted, mutedByUser: muted };
    if (source.publishedTrack) source.publishedTrack.muted = muted;
    const capture = captures.get(sourceId);
    if (capture) {
      // Silence is immediate; telling the room follows.
      capture.strip.raw.enabled = !muted;
      if (capture.sending) capture.sending.enabled = !muted;
      if (capture.published) await (muted ? capture.published.mute() : capture.published.unmute());
      if (!muted && capture.strip.raw.readyState !== "live") {
        capture.key = "";
        await reconcileLocal();
      }
    }
    return answer();
  },
  audio_set_local_webrtc_processing: async ({ sourceId, processing }: { sourceId: string; processing: WebRtcAudioProcessingSettings }) => {
    sourceOf(sourceId).channelStrip.webrtcProcessing = processing;
    await reconcileLocal();
    return answer();
  },
  audio_set_local_safety_limiter_ceiling: ({ sourceId, ceilingDb }: { sourceId: string; ceilingDb: number }) => local(sourceId, ({ channelStrip }) => { channelStrip.safetyLimiterCeilingDb = ceilingDb; }),
  audio_set_remote_safety_limiter_ceiling: ({ ceilingDb, ...target }: Remote & { ceilingDb: number }) => remote(target, ({ receiverChannelStrip }) => { receiverChannelStrip.safetyLimiterCeilingDb = ceilingDb; }),
  audio_publish_audio_source: async ({ sourceId }: { sourceId: string }) => {
    const source = sourceOf(sourceId);
    source.publishing = true;
    source.publishedTrack ??= publishedTrackFor(source);
    source.publishedTrack.muted = source.channelStrip.mute.muted;
    changed();
    await reconcileLocal();
    return answer();
  },
  audio_unpublish_audio_source: async ({ sourceId }: { sourceId: string }) => {
    const source = sourceOf(sourceId);
    source.publishing = false;
    source.publishedTrack = null;
    await reconcileLocal();
    return answer();
  },
  audio_publish_local_source_metadata: () => answer(),
  audio_unpublish_local_source_metadata: () => answer(),
  audio_update_published_track_metadata: ({ trackId, patch }: { trackId: string; patch: PublishedTrackMetadataPatch }) => {
    const track = state.localSources.find((source) => source.publishedTrack?.trackId === trackId)?.publishedTrack;
    if (track) Object.assign(track, patch);
    return answer();
  },
  audio_add_or_update_remote_track: () => answer(),
  audio_remove_remote_track: ({ remoteParticipantId, remoteTrackId }: Remote) => {
    dropRemote(remoteParticipantId, remoteTrackId);
    return answer();
  },
  audio_set_remote_track_gain: ({ gainDb, ...target }: Remote & { gainDb: number }) => remote(target, (entry) => {
    entry.receiverChannelStrip.gainDb = entry.preference.gainDb = clampGain(gainDb);
    // Your own hand on the fader holds it, as on the desktop.
    if (state.autoLevel.enabled && entry.track.sourceType === "microphone") entry.receiverChannelStrip.autoLevel.status = "manual";
    remembered[rememberKey(entry.track)] = { gainDb: entry.receiverChannelStrip.gainDb };
    writeJson(REMEMBERED_KEY, remembered);
  }),
  audio_set_auto_level: ({ enabled }: { enabled: boolean }) => {
    state.autoLevel.enabled = enabled;
    for (const { track, receiverChannelStrip } of state.remoteTracks) if (track.sourceType === "microphone") receiverChannelStrip.autoLevel.status = enabled ? "listening" : "off";
    return answer();
  },
  audio_resume_auto_level: ({ remoteParticipantId }: { remoteParticipantId: string }) => {
    for (const { track, receiverChannelStrip } of state.remoteTracks) if (track.participantId === remoteParticipantId && track.sourceType === "microphone" && state.autoLevel.enabled) receiverChannelStrip.autoLevel.status = "listening";
    return answer();
  },
  audio_set_remote_track_mute: ({ muted, ...target }: Remote & { muted: boolean }) => remote(target, (entry) => {
    entry.receiverChannelStrip.mute = { muted, mutedByUser: muted };
    entry.preference.muted = muted;
  }),
  audio_set_remote_noise_cleanup: () => { throw new Error("Cleaning up someone’s background noise needs the desktop app."); },

  audio_add_processor_to_remote_track: ({ kind, ...target }: Remote & { kind: AudioProcessorKind }) => remote(target, ({ receiverChannelStrip }) => { receiverChannelStrip.processorChain.processors.push(processor(kind)); }),
  audio_set_remote_processor_enabled: ({ processorId, enabled, ...target }: Remote & { processorId: string; enabled: boolean }) => remote(target, ({ receiverChannelStrip }) => { inChain(receiverChannelStrip.processorChain, processorId).enabled = enabled; }),
  audio_remove_processor_from_remote_track: ({ processorId, ...target }: Remote & { processorId: string }) => remote(target, ({ receiverChannelStrip }) => without(receiverChannelStrip.processorChain, processorId)),
  audio_update_remote_processor_parameter: ({ processorId, parameterName, value, ...target }: Remote & { processorId: string; parameterName: string; value: boolean | number }) => remote(target, ({ receiverChannelStrip }) => setParameter(inChain(receiverChannelStrip.processorChain, processorId), parameterName, value)),
  audio_reorder_remote_processors: ({ orderedProcessorIds, ...target }: Remote & { orderedProcessorIds: string[] }) => remote(target, ({ receiverChannelStrip }) => reorder(receiverChannelStrip.processorChain, orderedProcessorIds)),
  audio_reset_remote_track_processor_chain: (target: Remote) => remote(target, ({ receiverChannelStrip }) => { Object.assign(receiverChannelStrip, { processorChain: { processors: [] }, presetId: null, preset: "neutral" }); }),
  audio_reset_remote_track_to_safe_defaults: (target: Remote) => remote(target, (entry) => { entry.receiverChannelStrip = { ...newRemoteStrip(), autoLevel: entry.receiverChannelStrip.autoLevel }; }),

  audio_add_processor_to_local_channel: ({ sourceId, kind }: { sourceId: string; kind: AudioProcessorKind }) => local(sourceId, ({ channelStrip }) => { channelStrip.processorChain.processors.push(processor(kind)); }),
  audio_set_processor_enabled: ({ sourceId, processorId, enabled }: { sourceId: string; processorId: string; enabled: boolean }) => local(sourceId, ({ channelStrip }) => { inChain(channelStrip.processorChain, processorId).enabled = enabled; }),
  audio_remove_processor_from_local_channel: ({ sourceId, processorId }: { sourceId: string; processorId: string }) => local(sourceId, ({ channelStrip }) => without(channelStrip.processorChain, processorId)),
  audio_update_processor_parameter: ({ sourceId, processorId, parameterName, value }: { sourceId: string; processorId: string; parameterName: string; value: boolean | number }) => local(sourceId, ({ channelStrip }) => setParameter(inChain(channelStrip.processorChain, processorId), parameterName, value)),
  audio_reorder_processors: ({ sourceId, orderedProcessorIds }: { sourceId: string; orderedProcessorIds: string[] }) => local(sourceId, ({ channelStrip }) => reorder(channelStrip.processorChain, orderedProcessorIds)),
  audio_reset_local_channel_processor_chain: ({ sourceId }: { sourceId: string }) => local(sourceId, ({ channelStrip }) => { Object.assign(channelStrip, { processorChain: { processors: [] }, presetId: null, preset: "neutral" }); }),
  audio_reset_local_channel_to_safe_defaults: ({ sourceId }: { sourceId: string }) => local(sourceId, (source) => { source.channelStrip = { ...newLocalStrip(), mute: source.channelStrip.mute, webrtcProcessing: source.channelStrip.webrtcProcessing }; }),
});
