// The web app's video engine: the browser version of src-tauri/src/video. One connection
// watches (the user's own identity), and a second sends (`#video`), opened only once there
// is a camera or a screen to send.

import { type ConnectionQuality, LocalVideoTrack, type RemoteParticipant, type RemoteTrackPublication, Room, RoomEvent, Track, VideoPreset } from "livekit-client";
import { api } from "@/lib/api";
import { stripSidecarIdentity } from "@/lib/mediaIdentity";
import {
  DEFAULT_VIDEO_PROFILE, VIDEO_STATE_CHANGED_EVENT,
  type RemoteVideoTrackState, type SelfPreviewMode, type VideoConnectionQuality, type VideoMixerState, type VideoParticipantState, type VideoPresentationProfile,
  type VideoQualityProfile, type VideoSourceKind, type VideoSourceState, type VideoStreamStats, type VideoTrackSource,
} from "@/lib/video";
import { addSharedSound, removeSource } from "./audio";
import { emit, registerCommands } from "./bus";
import { setPicture, STREAM_BASE } from "./pictures";
import { joined } from "./transport";
import { captureError, clearWatching, coalesced, lossFor, serial, setWatching, waitUntilOpened, watching } from "./shared";

const WATCHING = "raven.watching";
const REPORTS_WATCHING = "raven.reports_watching";
const SHARE_PAUSED = "raven.share.paused";

const state: VideoMixerState = { connected: false, localSources: [], viewerConnected: false, selfPreviewMode: "local", presentation: { profile: "balanced" }, participants: [], remoteTracks: [], sessionLost: false, sessionLostFatal: false };

let viewer: Room | null = null;
let viewerHeld = false;
let sender: Room | null = null;
let senderHeld = false;
let address: { url: string; nestId: string } | null = null;
/** What the person chose to receive, by `userId/source`. Cameras arrive by default, shares do not. */
const choices = new Map<string, boolean>();
interface Sending { track: MediaStreamTrack; audioSourceId: string | null; published: LocalVideoTrack | null }
const sending = new Map<string, Sending>();
const inOrder = serial();

const snapshot = () => structuredClone(state);
const changed = coalesced(() => void emit(VIDEO_STATE_CHANGED_EVENT, snapshot()));
const answer = () => {
  changed();
  return snapshot();
};

// ---- watching ----------------------------------------------------------------------

const sourceOf = (publication: RemoteTrackPublication): VideoTrackSource | null =>
  publication.kind !== Track.Kind.Video ? null : publication.source === Track.Source.Camera ? "camera" : publication.source === Track.Source.ScreenShare ? "screenshare" : null;
const streamId = (publication: RemoteTrackPublication) => `remote-${publication.trackSid}`;
const WATCHABLE = /^[A-Za-z0-9_-]{1,64}$/;
export const encodeWatching = (ids: Iterable<string>) => [...new Set(ids)].filter((id) => WATCHABLE.test(id)).sort().slice(0, 32).join(",");
export const decodeWatching = (value: string) => [...new Set(value.split(",").map((id) => id.trim()).filter((id) => WATCHABLE.test(id)))].sort().slice(0, 32);

const QUALITY: readonly VideoConnectionQuality[] = ["lost", "poor", "good", "excellent"];
function worse(left: VideoConnectionQuality, right: ConnectionQuality | VideoConnectionQuality): VideoConnectionQuality {
  if (right === "unknown") return left;
  if (left === "unknown") return right as VideoConnectionQuality;
  return QUALITY[Math.min(QUALITY.indexOf(left), QUALITY.indexOf(right as VideoConnectionQuality))] ?? "unknown";
}

function wanted(userId: string, source: VideoTrackSource) {
  if (userId === localId()) return state.selfPreviewMode === "rtc";
  return choices.get(`${userId}/${source}`) ?? source === "camera";
}
const localId = () => (viewer ? stripSidecarIdentity(viewer.localParticipant.identity) : "");

let told = "";
function tellWatching() {
  if (!viewer || viewerHeld) return;
  const value = encodeWatching(watching);
  if (value === told) return;
  told = value;
  void viewer.localParticipant.setAttributes({ [REPORTS_WATCHING]: "1", [WATCHING]: value }).catch(() => { told = "?"; });
}

/** Subscribes to what is wanted and redraws who is here. Runs after every change in the room. */
function reflect() {
  if (!viewer) return;
  const room = viewer;
  const me = localId();
  const people = new Map<string, VideoParticipantState>([[me, { participantId: me, displayName: room.localParticipant.name ?? "", isLocal: true, audioMuted: true, speaking: room.localParticipant.isSpeaking, connectionQuality: worse("unknown", room.localParticipant.connectionQuality), watching: [] }]]);
  const tracks: RemoteVideoTrackState[] = [];
  const shown = new Set<string>();
  const sharersWatched = new Set<string>();
  for (const participant of room.remoteParticipants.values()) {
    const participantId = stripSidecarIdentity(participant.identity);
    const displayName = participant.name || participantId;
    const person = people.get(participantId) ?? { participantId, displayName, isLocal: participantId === me, audioMuted: true, speaking: false, connectionQuality: "unknown" as const, watching: [] };
    people.set(participantId, person);
    if (!person.displayName || person.displayName === participantId) person.displayName = displayName;
    person.speaking ||= participant.isSpeaking;
    person.connectionQuality = worse(person.connectionQuality, participant.connectionQuality);
    const list = participant.attributes[WATCHING];
    if (list) person.watching = [...new Set([...(person.watching ?? []), ...decodeWatching(list)])].filter((id) => id !== participantId).sort();
    for (const publication of participant.trackPublications.values() as Iterable<RemoteTrackPublication>) {
      if (publication.source === Track.Source.Microphone && !publication.isMuted) person.audioMuted = false;
      const source = sourceOf(publication);
      if (!source) continue;
      const desired = !viewerHeld && wanted(participantId, source);
      if (publication.isDesired !== desired) publication.setSubscribed(desired);
      if (desired && source === "screenshare" && participantId !== me) sharersWatched.add(participantId);
      const id = streamId(publication);
      const track = publication.videoTrack;
      if (track) {
        setPicture(id, track as never);
        shown.add(id);
      }
      tracks.push({
        streamId: id, participantId, displayName, source, muted: publication.isMuted, subscribed: Boolean(track), desired, isSelf: participantId === me,
        pausedReason: source === "screenshare" && participant.attributes[SHARE_PAUSED] === "minimized" ? "minimized" : null,
      });
    }
  }
  for (const track of state.remoteTracks) if (!shown.has(track.streamId)) setPicture(track.streamId, null);
  for (const id of [...watching]) if (!sharersWatched.has(id)) setWatching(id, false);
  for (const id of sharersWatched) setWatching(id, true);
  tellWatching();
  tracks.sort((left, right) => left.participantId.localeCompare(right.participantId) || left.source.localeCompare(right.source));
  const participants = [...people.values()];
  if (state.viewerConnected && JSON.stringify([participants, tracks]) === JSON.stringify([state.participants, state.remoteTracks])) return;
  Object.assign(state, { viewerConnected: true, participants, remoteTracks: tracks });
  changed();
}

function forgetViewer() {
  for (const track of state.remoteTracks) setPicture(track.streamId, null);
  Object.assign(state, { viewerConnected: false, participants: [], remoteTracks: [] });
  told = "";
}

async function closeRoom(room: Room | null) {
  if (!room) return;
  room.removeAllListeners();
  await room.disconnect(false).catch(() => undefined);
}

async function connectViewer(url: string, token: string, held: boolean) {
  const previous = viewer;
  const room = new Room({ adaptiveStream: true, dynacast: false });
  viewer = room;
  viewerHeld = held;
  forgetViewer();
  await closeRoom(previous);
  const redraw = coalesced(() => viewer === room && reflect());
  for (const event of [
    RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed,
    RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.ActiveSpeakersChanged, RoomEvent.ConnectionQualityChanged, RoomEvent.ParticipantAttributesChanged,
    RoomEvent.ParticipantNameChanged, RoomEvent.ParticipantPermissionsChanged,
  ] as const) room.on(event, redraw);
  room.on(RoomEvent.Reconnected, () => {
    told = "";
    redraw();
  });
  room.on(RoomEvent.Disconnected, (reason) => {
    if (viewer !== room) return;
    viewer = null;
    forgetViewer();
    const loss = lossFor(reason);
    Object.assign(state, { connected: false, sessionLost: true, sessionLostFatal: !loss.recoverable });
    changed();
  });
  try {
    await room.connect(url, token, { autoSubscribe: false });
    await joined(room);
  } catch (error) {
    if (viewer === room) viewer = null;
    await closeRoom(room);
    throw new Error(`Couldn’t reach the call’s video${error instanceof Error && error.message ? `: ${error.message}` : "."}`);
  }
  if (viewer !== room) throw new Error("The call was left while it was connecting.");
  reflect();
}

// ---- sending -----------------------------------------------------------------------

const BITRATE: Record<string, number> = { presentation: 2_500_000, high: 3_500_000, highMotion: 3_500_000, balanced: 1_700_000, low: 600_000, custom: 2_000_000 };

/** The room a token is for, so a fresh one can be asked for when a camera starts late in a call. */
function nestIdFrom(token: string) {
  try {
    const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { video?: { room?: string } };
    return claims.video?.room?.replace(/^raven-nest-/, "") ?? "";
  } catch {
    return "";
  }
}

async function connectSender(url: string, token: string, held: boolean) {
  const previous = sender;
  const room = new Room({ dynacast: true });
  sender = room;
  senderHeld = held;
  for (const entry of sending.values()) entry.published = null;
  await closeRoom(previous);
  room.on(RoomEvent.Disconnected, () => {
    if (sender !== room) return;
    sender = null;
    for (const entry of sending.values()) entry.published = null;
    for (const source of state.localSources) source.publishedTrack = null;
    changed();
    // The viewer reports a lost call. A sender lost on its own comes back by itself.
    if (viewer && sending.size) window.setTimeout(() => void reconcile(), 2000);
  });
  try {
    await room.connect(url, token, { autoSubscribe: false });
    await joined(room);
  } catch (error) {
    if (sender === room) sender = null;
    await closeRoom(room);
    throw error;
  }
}

async function send(source: VideoSourceState, entry: Sending) {
  const camera = source.kind === "camera";
  const track = new LocalVideoTrack(entry.track, undefined, true);
  const { profile } = source;
  const encoding = { maxBitrate: BITRATE[profile.profileId] ?? 2_000_000, maxFramerate: profile.fps };
  await sender!.localParticipant.publishTrack(track, {
    name: `raven-video-${source.id}`, source: camera ? Track.Source.Camera : Track.Source.ScreenShare, videoCodec: "vp8", backupCodec: false, simulcast: camera,
    ...(camera ? { videoEncoding: encoding, videoSimulcastLayers: [new VideoPreset(320, 180, 160_000, 15)] } : { screenShareEncoding: encoding, degradationPreference: profile.fps > 15 ? "balanced" as const : "maintain-resolution" as const }),
  });
  entry.published = track;
  const now = String(Date.now());
  source.publishedTrack = { trackId: source.id, webrtcTrackId: entry.track.id, source: camera ? "camera" : "screenshare", createdAt: now, updatedAt: now };
}

function reconcile(): Promise<void> {
  return inOrder(async () => {
    if (!viewer || viewerHeld || !address) return;
    for (const source of [...state.localSources]) {
      try {
        // A camera chosen before the call opens now that there is someone to send it to.
        if (!sending.has(source.id)) {
          const track = await openCamera(source.targetId, source.profile);
          // Turned off, or the call left, while the browser was asking: nothing may stay open.
          if (!address || !state.localSources.includes(source)) {
            track.stop();
            continue;
          }
          useTrack(source, track, null);
        }
        const entry = sending.get(source.id);
        if (!entry || entry.published) continue;
        if (!sender || senderHeld) {
          const token = await api.liveKitToken(address.nestId, "video");
          await connectSender(address.url || token.url, token.token, false);
        }
        if (sending.get(source.id) !== entry) continue;
        await send(source, entry);
        setRuntime(source, { status: "running", error: null });
      } catch (error) {
        setRuntime(source, { status: "error", error: error instanceof Error && error.message ? error.message : "Your video could not be sent." });
      }
    }
    changed();
  });
}

function setRuntime(source: VideoSourceState, patch: Partial<VideoSourceState["runtime"]>) {
  const settings = sending.get(source.id)?.track.getSettings();
  source.runtime = { ...source.runtime, width: settings?.width ?? null, height: settings?.height ?? null, fps: settings?.frameRate ?? null, updatedAt: String(Date.now()), ...patch };
}

const constraints = ({ width, height, fps }: VideoQualityProfile) => ({ width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fps, max: Math.max(fps, 1) } });

function addSource(kind: VideoSourceKind, displayName: string, targetId: string, profile: VideoQualityProfile, track: MediaStreamTrack | null, audioSourceId: string | null) {
  const source: VideoSourceState = {
    id: crypto.randomUUID(), kind, displayName, targetId, processId: null, enabled: true, publishing: true, profile, linkedAudioSourceId: audioSourceId, publishedTrack: null,
    runtime: { status: "inactive", width: null, height: null, fps: null, pausedReason: null, error: null, updatedAt: null },
  };
  state.localSources.push(source);
  if (track) useTrack(source, track, audioSourceId);
  return source;
}

function useTrack(source: VideoSourceState, track: MediaStreamTrack, audioSourceId: string | null) {
  track.contentHint = source.kind === "camera" || source.profile.fps > 15 ? "motion" : "detail";
  sending.set(source.id, { track, audioSourceId, published: null });
  setPicture(`local-${source.id}`, track);
  setRuntime(source, { status: "running", error: null });
  // "Stop sharing" in the browser's own bar, or a camera taken by another app.
  track.addEventListener("ended", () => void stopSource(source.id));
}

export async function stopSource(id: string) {
  const entry = sending.get(id);
  sending.delete(id);
  state.localSources = state.localSources.filter((source) => source.id !== id);
  if (!entry) return changed();
  setPicture(`local-${id}`, null);
  entry.track.stop();
  changed();
  await inOrder(async () => {
    if (entry.published && sender) await sender.localParticipant.unpublishTrack(entry.published, true).catch(() => undefined);
    if (sending.size === 0 && sender && !senderHeld) {
      const room = sender;
      sender = null;
      await closeRoom(room);
    }
  });
  if (entry.audioSourceId) await removeSource(entry.audioSourceId);
}

const phone = () => matchMedia("(pointer: coarse)").matches;

async function openCamera(cameraId: string, profile: VideoQualityProfile) {
  const facing = cameraId === "user" || cameraId === "environment";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { ...constraints(profile), ...(facing ? { facingMode: { ideal: cameraId } } : cameraId ? { deviceId: { ideal: cameraId } } : {}) } });
    return stream.getVideoTracks()[0]!;
  } catch (error) {
    throw captureError(error, "camera");
  }
}

// A phone stops the camera of a page that is not in front. Say so instead of a frozen face.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void reconcile();
});

/** The stream a picture-in-picture window shows. No person means your own camera. */
export function streamIdFor(participantId: string | null, source: "camera" | "screen"): string | null {
  if (participantId === null) {
    const own = state.localSources.find((entry) => entry.kind === "camera");
    return own ? `local-${own.id}` : null;
  }
  return state.remoteTracks.find((track) => track.participantId === participantId && track.source === (source === "screen" ? "screenshare" : "camera"))?.streamId ?? null;
}

// ---- measurements ------------------------------------------------------------------

const lastStats = new Map<string, { at: number; bytes: number; frames: number; lost: number; packets: number }>();
async function streamStats(ids: string[] | null): Promise<VideoStreamStats[]> {
  const result: VideoStreamStats[] = [];
  for (const participant of viewer?.remoteParticipants.values() ?? []) {
    for (const publication of (participant as RemoteParticipant).trackPublications.values() as Iterable<RemoteTrackPublication>) {
      const source = sourceOf(publication);
      const id = streamId(publication);
      if (!source || !publication.videoTrack || (ids && !ids.includes(id))) continue;
      const report = await publication.videoTrack.getRTCStatsReport();
      let inbound: Record<string, unknown> | undefined;
      const codecs = new Map<string, string>();
      report?.forEach((entry: Record<string, unknown>) => {
        if (entry.type === "inbound-rtp") inbound = entry;
        if (entry.type === "codec") codecs.set(String(entry.id), String(entry.mimeType));
      });
      if (!inbound) continue;
      const number = (name: string) => (typeof inbound![name] === "number" ? (inbound![name] as number) : null);
      const now = { at: Date.now(), bytes: number("bytesReceived") ?? 0, frames: number("framesDecoded") ?? 0, lost: number("packetsLost") ?? 0, packets: number("packetsReceived") ?? 0 };
      const before = lastStats.get(id);
      lastStats.set(id, now);
      const seconds = before ? (now.at - before.at) / 1000 : 0;
      const expected = before ? now.packets - before.packets + now.lost - before.lost : 0;
      const jitter = number("jitter");
      result.push({
        streamId: id, participantId: stripSidecarIdentity(participant.identity), source, width: number("frameWidth"), height: number("frameHeight"),
        receivedFps: number("framesPerSecond"), decodedFps: seconds ? (now.frames - before!.frames) / seconds : null, shownFps: number("framesPerSecond"),
        bitrateBps: seconds ? ((now.bytes - before!.bytes) * 8) / seconds : null, packetsLost: now.lost, packetLossFraction: before ? (expected > 0 ? Math.max(0, now.lost - before.lost) / expected : 0) : null,
        jitterMs: jitter === null ? null : jitter * 1000, framesDropped: number("framesDropped") ?? 0, codec: codecs.get(String(inbound.codecId)) ?? null,
        decoderImplementation: typeof inbound.decoderImplementation === "string" ? inbound.decoderImplementation : null, powerEfficientDecoder: typeof inbound.powerEfficientDecoder === "boolean" ? inbound.powerEfficientDecoder : null,
        publishedWidth: publication.dimensions?.width ?? null, publishedHeight: publication.dimensions?.height ?? null, presentEncodeMs: null,
      });
    }
  }
  return result;
}

async function networkTotals() {
  const totals = { cameraSentBytes: 0, screenShareSentBytes: 0, cameraReceivedBytes: 0, screenShareReceivedBytes: 0 };
  const sum = async (track: { getRTCStatsReport(): Promise<RTCStatsReport | undefined> } | null | undefined, type: string, field: string) => {
    let bytes = 0;
    (await track?.getRTCStatsReport())?.forEach((entry: Record<string, unknown>) => { if (entry.type === type && typeof entry[field] === "number") bytes += entry[field] as number; });
    return bytes;
  };
  for (const source of state.localSources) totals[source.kind === "camera" ? "cameraSentBytes" : "screenShareSentBytes"] += await sum(sending.get(source.id)?.published, "outbound-rtp", "bytesSent");
  for (const participant of viewer?.remoteParticipants.values() ?? []) {
    for (const publication of participant.trackPublications.values() as Iterable<RemoteTrackPublication>) {
      const source = sourceOf(publication);
      if (source) totals[source === "camera" ? "cameraReceivedBytes" : "screenShareReceivedBytes"] += await sum(publication.videoTrack, "inbound-rtp", "bytesReceived");
    }
  }
  return totals;
}

const canShareScreen = () => typeof navigator.mediaDevices?.getDisplayMedia === "function" && !phone();

registerCommands({
  video_get_state: snapshot,
  video_get_capabilities: () => {
    const camera = Boolean(navigator.mediaDevices?.getUserMedia);
    const screen = canShareScreen();
    return { os: "web", issues: [], supportedSourceKinds: [...(camera ? ["camera"] : []), ...(screen ? ["display"] : [])], supportsCamera: camera, supportsDisplayCapture: screen, supportsWindowCapture: false, supportsDisplayAudio: screen, supportsWindowAudio: false };
  },
  video_get_network_totals: networkTotals,
  video_get_quality_report: () => ({ screenShareTransmit: null, screenShareReceive: null }),
  video_get_stream_stats: ({ streamIds }: { streamIds: string[] | null }) => streamStats(streamIds),
  video_get_stream_endpoint: () => ({ baseUrl: STREAM_BASE }),
  // The browser shows the same camera track it sends, so there is no separate preview to pause.
  video_set_local_preview_enabled: () => undefined,
  video_set_view_size: () => undefined,
  video_playback_check: () => { throw new Error("Ask the browser."); },
  video_set_self_preview_mode: ({ mode }: { mode: SelfPreviewMode }) => {
    state.selfPreviewMode = mode;
    reflect();
    return answer();
  },
  video_set_presentation_profile: ({ profile }: { profile: VideoPresentationProfile }) => {
    state.presentation = { profile };
    return answer();
  },
  video_set_remote_video_receiving: ({ participantId, source, receiving }: { participantId: string; source: VideoTrackSource; receiving: boolean }) => {
    choices.set(`${participantId}/${source}`, receiving);
    reflect();
    return answer();
  },
  video_connect_room: async ({ url, token, viewerToken, rejoin, held }: { url: string; token: string; viewerToken: string; rejoin?: boolean; held?: boolean }) => {
    address = { url, nestId: nestIdFrom(viewerToken) || nestIdFrom(token) };
    Object.assign(state, { sessionLost: false, sessionLostFatal: false });
    if (!rejoin) choices.clear();
    if (!(rejoin && viewer?.state === "connected")) await connectViewer(url, viewerToken, Boolean(held));
    // A server that lets someone in only once every connection is there needs this one too.
    if (held && !sender) await connectSender(url, token, true);
    state.connected = true;
    await reconcile();
    return answer();
  },
  video_open_entry: async () => {
    if (!viewer) throw new Error("The call’s video is not connected.");
    if (viewerHeld) {
      await waitUntilOpened(viewer);
      viewerHeld = false;
    }
    if (senderHeld && sender) {
      await waitUntilOpened(sender).catch(() => undefined);
      senderHeld = false;
    }
    reflect();
    await reconcile();
    // Nothing to send yet: a phone is better off without an idle connection.
    if (sending.size === 0 && sender) {
      const idle = sender;
      sender = null;
      await closeRoom(idle);
    }
    return answer();
  },
  video_disconnect_room: async () => {
    const rooms = [viewer, sender];
    viewer = sender = null;
    viewerHeld = senderHeld = false;
    address = null;
    forgetViewer();
    clearWatching();
    for (const source of [...state.localSources]) await stopSource(source.id);
    await Promise.all(rooms.map(closeRoom));
    Object.assign(state, { connected: false, sessionLost: false, sessionLostFatal: false });
    return answer();
  },
  video_list_cameras: async () => {
    if (!navigator.mediaDevices?.getUserMedia) return [];
    // A phone has many lenses with long names; front and back is the choice people make.
    if (phone()) return [{ id: "user", name: "Front camera" }, { id: "environment", name: "Back camera" }];
    const found = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "videoinput");
    if (!found.some((device) => device.label)) return found.length ? [{ id: "user", name: "Default camera" }] : [];
    return found.map((device, index) => ({ id: device.deviceId, name: device.label || `Camera ${index + 1}` }));
  },
  video_list_displays: () => (canShareScreen() ? [{ id: "browser", name: "Choose in your browser", width: screen.width, height: screen.height, isPrimary: true, thumbnailDataUrl: null }] : []),
  video_list_windows: () => [],
  video_start_camera: async ({ cameraId, displayName, profile }: { cameraId: string; displayName: string; profile?: VideoQualityProfile }) => {
    // Outside a call the choice is kept and no camera is opened, as in the desktop app.
    const nestId = address?.nestId;
    const track = viewer ? await openCamera(cameraId, profile ?? DEFAULT_VIDEO_PROFILE) : null;
    // The call was left while the browser was asking: nothing may stay open.
    if (address?.nestId !== nestId) {
      track?.stop();
      return answer();
    }
    for (const source of state.localSources.filter((entry) => entry.kind === "camera")) await stopSource(source.id);
    addSource("camera", displayName || "Camera", cameraId, profile ?? DEFAULT_VIDEO_PROFILE, track, null);
    await reconcile();
    return answer();
  },
  video_start_display_share: async ({ withSystemAudio, profile }: { displayName: string; withSystemAudio: boolean; profile?: VideoQualityProfile }) => {
    const nestId = address?.nestId;
    if (!viewer) throw new Error("Join the call first, then share your screen.");
    let stream: MediaStream;
    const quality = profile ?? DEFAULT_VIDEO_PROFILE;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: quality.fps }, width: { max: quality.width }, height: { max: quality.height } }, audio: withSystemAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true } as MediaTrackConstraints : false });
    } catch (error) {
      throw captureError(error, "screen");
    }
    if (address?.nestId !== nestId) {
      stream.getTracks().forEach((track) => track.stop());
      return answer();
    }
    for (const source of state.localSources.filter((entry) => entry.kind !== "camera")) await stopSource(source.id);
    const [sound] = stream.getAudioTracks();
    const audioSourceId = sound ? addSharedSound("Screen sound", sound) : null;
    addSource("display", stream.getVideoTracks()[0]!.label || "Screen", "browser", quality, stream.getVideoTracks()[0]!, audioSourceId);
    await reconcile();
    return answer();
  },
  video_start_window_share: () => { throw new Error("Choose what to share in your browser."); },
  video_set_source_profile: async ({ sourceId, profile }: { sourceId: string; profile: VideoQualityProfile }) => {
    const source = state.localSources.find((entry) => entry.id === sourceId);
    const entry = sending.get(sourceId);
    if (!source) throw new Error("That video is no longer being sent.");
    source.profile = profile;
    if (!entry) return answer();
    await entry.track.applyConstraints(constraints(profile)).catch(() => undefined);
    await inOrder(async () => {
      if (!entry.published || !sender) return;
      await sender.localParticipant.unpublishTrack(entry.published, false);
      entry.published = null;
    });
    await reconcile();
    return answer();
  },
  video_stop_source: async ({ sourceId }: { sourceId: string }) => {
    await stopSource(sourceId);
    return answer();
  },
});
