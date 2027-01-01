// The audio engine's state, without any browser audio: what a new strip looks like, the
// built-in presets and the processor chain. Mirrors src-tauri/src/audio/domain.rs.

import type {
  AudioPresetDefinition, AudioPresetTarget, AudioProcessorKind, AudioProcessorParameters, AudioProcessorState,
  AudioSourceState, AudioSourceType, ChannelHealthState, LocalChannelStripState, MeterState, PublishedTrackMetadata,
  RemoteAudioTrackState, RemoteChannelStripState,
} from "@/lib/audio";

export const FLOOR_DB = -90;
export const SILENT: MeterState = { peakDb: FLOOR_DB, rmsDb: FLOOR_DB, clipping: false };

export function healthFor(meter: MeterState, ceilingDb = -1): ChannelHealthState {
  return {
    clipping: meter.clipping, clippingCount: 0, recentClipping: meter.clipping, tooQuiet: false, tooLoud: meter.rmsDb > -6,
    nearClipping: meter.peakDb > -1, silenceDetected: meter.rmsDb <= -70, peakDb: meter.peakDb, rmsDb: meter.rmsDb,
    shortTermLoudnessDb: null, latencySamples: 0, processorCpuEstimate: null, safetyLimiterActive: false, safetyLimiterCeilingDb: ceilingDb,
  };
}

const NAMES: Record<AudioProcessorKind, string> = {
  gain: "Gain", mute: "Mute", meter: "Meter", highPassFilter: "High-pass filter", lowPassFilter: "Low-pass filter", limiter: "Limiter",
  noiseGate: "Noise gate", eq: "EQ", compressor: "Compressor", custom: "Custom", unknown: "Processor",
};

const DEFAULTS: Partial<Record<AudioProcessorKind, AudioProcessorParameters>> = {
  gain: { gainDb: 0 }, mute: { muted: false }, highPassFilter: { cutoffHz: 80 }, lowPassFilter: { cutoffHz: 12000 },
  limiter: { thresholdDb: -1, releaseMs: 50 }, noiseGate: { thresholdDb: -45, attackMs: 5, releaseMs: 80 },
  compressor: { thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 100 },
  eq: { eqBands: [120, 500, 2500, 8000].map((frequencyHz) => ({ frequencyHz, gainDb: 0, q: 1 })) },
};

export function processor(kind: AudioProcessorKind, parameters: AudioProcessorParameters = DEFAULTS[kind] ?? {}): AudioProcessorState {
  return { id: crypto.randomUUID(), kind, displayName: NAMES[kind] ?? "Processor", enabled: true, parameters: structuredClone(parameters), latencySamples: null };
}

export function newLocalStrip(): LocalChannelStripState {
  return {
    gainDb: 0, pan: 0, mute: { muted: false, mutedByUser: false }, solo: false, monitorEnabled: false,
    // Strong and Studio suppression are native; the browser's own is "standard".
    webrtcProcessing: { noiseSuppression: "standard", noiseSuppressionDepth: "balanced", echoCancellation: true, autoGainControl: true },
    preset: "neutral", presetId: null, safetyLimiterCeilingDb: -1, processorChain: { processors: [] }, meter: SILENT, health: healthFor(SILENT),
  };
}

export function newRemoteStrip(): RemoteChannelStripState {
  return {
    gainDb: 0, mute: { muted: false, mutedByUser: false }, pinned: false, noiseCleanup: false, autoLevel: { status: "off", speechLoudnessDb: null },
    preset: "neutral", presetId: null, safetyLimiterCeilingDb: -1, processorChain: { processors: [] }, meter: SILENT, health: healthFor(SILENT),
  };
}

export function newSource(ownerId: string, sourceType: AudioSourceType, displayName: string, captureDeviceId: string | null): AudioSourceState {
  return {
    id: crypto.randomUUID(), ownerId, sourceType, displayName, captureDeviceId: captureDeviceId || null, appExeName: null, appIconDataUrl: null,
    enabled: true, publishing: false,
    runtime: { status: "inactive", sampleRate: null, channelCount: null, format: "f32", deviceId: null, deviceName: null, error: null, updatedAt: null, noiseSuppression: null },
    channelStrip: newLocalStrip(), publishedTrack: null,
  };
}

/** A source keeps one track identity for life, so listeners keep their own settings for it. */
export function publishedTrackFor(source: AudioSourceState): PublishedTrackMetadata {
  const now = String(Date.now());
  return {
    trackId: source.id, sourceId: source.id, participantId: source.ownerId, kind: "audio", sourceType: source.sourceType, displayName: source.displayName,
    deviceName: source.runtime.deviceName, appName: null, appExeName: null, appIconDataUrl: null, controllable: true, defaultGainDb: source.channelStrip.gainDb,
    muted: source.channelStrip.mute.muted, codec: null, encoding: null, createdAt: now, updatedAt: now, webrtcTrackId: `raven-audio-${source.id}`,
  };
}

export function newRemoteTrack(track: PublishedTrackMetadata): RemoteAudioTrackState {
  return {
    track, receiverChannelStrip: newRemoteStrip(), subscribed: false, subscriptionStatus: "pending",
    preference: { remoteParticipantId: track.participantId, remoteTrackId: track.trackId, gainDb: 0, muted: false, processorChain: { processors: [] }, localDisplayAlias: null },
  };
}

const AUDIO_NAME = /^raven-audio-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;
/** The track's id from its LiveKit name, or null for one Raven did not publish. */
export function trackIdFromName(name: string): string | null {
  return AUDIO_NAME.exec(name)?.[1]?.toLowerCase() ?? null;
}

export interface SourceDescription { sourceType: AudioSourceType; displayName: string; deviceName: string | null; appName: string | null; appExeName: string | null; appIconDataUrl: string | null; screenShare: boolean }

const TYPES: readonly AudioSourceType[] = ["microphone", "screenAudio", "systemAudio", "appAudio", "testTone"];
const text = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 200) : null);

/** What another person's `#audio` connection says about its tracks. Anything malformed is ignored. */
export function parseSourceMetadata(metadata: string | undefined): Map<string, SourceDescription> {
  const known = new Map<string, SourceDescription>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata || "{}");
  } catch {
    return known;
  }
  if (!parsed || typeof parsed !== "object") return known;
  for (const [trackId, raw] of Object.entries(parsed).slice(0, 32)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const icon = text(typeof entry.appIconDataUrl === "string" && entry.appIconDataUrl.startsWith("data:image/png;base64,") ? "ok" : null) ? (entry.appIconDataUrl as string) : null;
    known.set(trackId.toLowerCase(), {
      sourceType: TYPES.find((type) => type === entry.sourceType) ?? "unknown", displayName: text(entry.displayName) ?? "", deviceName: text(entry.deviceName),
      appName: text(entry.appName), appExeName: text(entry.appExeName), appIconDataUrl: icon, screenShare: entry.screenShare === true,
    });
  }
  return known;
}

export function describeSources(sources: readonly AudioSourceState[], shareSourceIds: ReadonlySet<string>): string {
  return JSON.stringify(Object.fromEntries(sources.filter((source) => source.publishing && source.publishedTrack).map((source) => [source.publishedTrack!.trackId, {
    sourceType: source.sourceType, displayName: source.displayName, deviceName: null, appName: null, appExeName: null, appIconDataUrl: null, screenShare: shareSourceIds.has(source.id),
  }])));
}

const preset = (presetId: string, name: string, description: string, target: AudioPresetTarget, gainDb: number, chain: [AudioProcessorKind, AudioProcessorParameters?][]): AudioPresetDefinition => ({
  presetId, name, description, target, gainDb, muted: false, builtIn: true, userCreated: false, createdAt: null, updatedAt: null,
  processorChain: { processors: chain.map(([kind, parameters]) => processor(kind, parameters)) },
});
const gate = (thresholdDb: number, attackMs: number, releaseMs: number): [AudioProcessorKind, AudioProcessorParameters] => ["noiseGate", { thresholdDb, attackMs, releaseMs }];
const comp = (thresholdDb: number, ratio: number, attackMs: number, releaseMs: number): [AudioProcessorKind, AudioProcessorParameters] => ["compressor", { thresholdDb, ratio, attackMs, releaseMs }];
const limit = (thresholdDb: number, releaseMs: number): [AudioProcessorKind, AudioProcessorParameters] => ["limiter", { thresholdDb, releaseMs }];

export const BUILT_IN_PRESETS: AudioPresetDefinition[] = [
  preset("broadcast-mic", "Broadcast Mic", "Close, even speech for a microphone you speak near.", "localMicrophone", 0, [["highPassFilter", { cutoffHz: 90 }], gate(-48, 4, 120), comp(-20, 3.5, 8, 140), limit(-1, 60), ["meter"]]),
  preset("clean-meeting-voice", "Clean Meeting Voice", "Light levelling for everyday calls.", "localMicrophone", 0, [["highPassFilter", { cutoffHz: 75 }], comp(-22, 2, 12, 120), ["meter"]]),
  preset("noisy-room-voice", "Noisy Room Voice", "Cuts rumble and closes between sentences.", "localMicrophone", -1, [["highPassFilter", { cutoffHz: 110 }], gate(-38, 3, 180), comp(-24, 3, 8, 160), limit(-2, 80)]),
  preset("screen-audio-low", "Screen Audio Low", "Keeps shared sound under voices.", "localScreenAudio", -12, [["gain", { gainDb: -6 }], limit(-3, 90), ["meter"]]),
  preset("background-music", "Background Music", "Quiet music behind a conversation.", "localMusic", -16, [["gain", { gainDb: -4 }], limit(-3, 120), ["meter"]]),
  preset("presentation-screen-audio", "Presentation Screen Audio", "Clear shared sound for something everyone should hear.", "localScreenAudio", -6, [comp(-12, 1.8, 20, 180), limit(-1.5, 100), ["meter"]]),
  preset("flat-no-processing", "Flat / No Processing", "No effects.", "anyAudioChannel", 0, []),
];

/** A copy of a preset's chain with its own processor ids. */
export const freshChain = (definition: AudioPresetDefinition) => ({ processors: definition.processorChain.processors.map((entry) => ({ ...structuredClone(entry), id: crypto.randomUUID() })) });

export function setParameter(target: AudioProcessorState, name: string, value: boolean | number) {
  const band = /^band(\d+)\.(frequencyHz|gainDb|q)$/.exec(name);
  if (band) {
    const entry = target.parameters.eqBands?.[Number(band[1])];
    if (entry && typeof value === "number") entry[band[2] as "frequencyHz" | "gainDb" | "q"] = value;
    return;
  }
  (target.parameters as Record<string, unknown>)[name] = value;
}
