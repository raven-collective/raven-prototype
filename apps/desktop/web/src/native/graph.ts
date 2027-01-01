// Web Audio: levels, effects and output. Voices at their normal volume play straight from
// an <audio> element, which keeps playing when the screen locks and stays inside the
// browser's echo canceller. Only a boost or an effect sends a track through Web Audio.

import type { MeterState, ProcessorChainState } from "@/lib/audio";
import { FLOOR_DB } from "./audioModel";

const GATE_WORKLET = `
registerProcessor("raven-gate", class extends AudioWorkletProcessor {
  constructor({ processorOptions: o }) {
    super();
    this.o = o; this.level = 0; this.gain = 1;
    this.port.onmessage = ({ data }) => { this.o = data; };
  }
  process([input], [output]) {
    const { thresholdDb, attackMs, releaseMs } = this.o;
    const open = Math.pow(10, thresholdDb / 20);
    const rise = 1 - Math.exp(-1000 / (Math.max(0.1, attackMs) * sampleRate));
    const fall = 1 - Math.exp(-1000 / (Math.max(1, releaseMs) * sampleRate));
    const frames = output[0].length;
    for (let i = 0; i < frames; i += 1) {
      let peak = 0;
      for (const channel of input) peak = Math.max(peak, Math.abs(channel[i]));
      this.level = Math.max(peak, this.level * 0.9995);
      const target = this.level >= open ? 1 : 0;
      this.gain += (target - this.gain) * (target > this.gain ? rise : fall);
      for (let c = 0; c < output.length; c += 1) output[c][i] = (input[c] || input[0] || output[c])[i] * this.gain;
    }
    return true;
  }
});`;

let context: AudioContext | null = null;
let gateReady = false;

export function audioContext(): AudioContext {
  if (!context || context.state === "closed") {
    context = new AudioContext({ latencyHint: "interactive" });
    gateReady = false;
    const url = URL.createObjectURL(new Blob([GATE_WORKLET], { type: "text/javascript" }));
    void context.audioWorklet?.addModule(url).then(() => { gateReady = true; }).catch(() => undefined).finally(() => URL.revokeObjectURL(url));
  }
  return context;
}

/** Resumes after iOS interrupts it (a phone call, the lock screen) or before the first tap. */
export async function resumeAudio() {
  if (context && context.state !== "running" && context.state !== "closed") await context.resume().catch(() => undefined);
}

export const fromDb = (db: number) => (db <= FLOOR_DB ? 0 : 10 ** (db / 20));
const toDb = (value: number) => (value > 0 ? Math.max(FLOOR_DB, 20 * Math.log10(value)) : FLOOR_DB);

const samples = new Float32Array(4096);
export function readLevel(analyser: AnalyserNode, gainDb = 0): MeterState {
  analyser.getFloatTimeDomainData(samples);
  let peak = 0;
  let sum = 0;
  for (const sample of samples) {
    peak = Math.max(peak, Math.abs(sample));
    sum += sample * sample;
  }
  const peakDb = Math.max(FLOOR_DB, toDb(peak) + gainDb);
  return { peakDb, rmsDb: Math.max(FLOOR_DB, toDb(Math.sqrt(sum / samples.length)) + gainDb), clipping: peakDb >= 0 };
}

export function newAnalyser() {
  const analyser = audioContext().createAnalyser();
  analyser.fftSize = samples.length;
  return analyser;
}

/** Whether a chain changes the sound at all. */
export function chainIsActive(chain: ProcessorChainState) {
  return chain.processors.some((entry) => entry.enabled && entry.kind !== "meter" && entry.kind !== "custom" && entry.kind !== "unknown");
}

/** Builds the enabled effects in order and returns the last node. */
export function connectChain(input: AudioNode, chain: ProcessorChainState, made: AudioNode[]): AudioNode {
  const ctx = audioContext();
  let tail = input;
  const add = (node: AudioNode) => {
    tail.connect(node);
    made.push(node);
    tail = node;
  };
  const compressor = (thresholdDb: number, ratio: number, attackMs: number, releaseMs: number, knee: number) => {
    const node = ctx.createDynamicsCompressor();
    node.threshold.value = Math.min(0, Math.max(-100, thresholdDb));
    node.ratio.value = Math.min(20, Math.max(1, ratio));
    node.attack.value = Math.min(1, Math.max(0, attackMs / 1000));
    node.release.value = Math.min(1, Math.max(0, releaseMs / 1000));
    node.knee.value = knee;
    add(node);
  };
  for (const { enabled, kind, parameters } of chain.processors) {
    if (!enabled) continue;
    if (kind === "gain" || kind === "mute") {
      const node = ctx.createGain();
      node.gain.value = kind === "mute" ? (parameters.muted ? 0 : 1) : fromDb(parameters.gainDb ?? 0);
      add(node);
    } else if (kind === "highPassFilter" || kind === "lowPassFilter") {
      const node = ctx.createBiquadFilter();
      node.type = kind === "highPassFilter" ? "highpass" : "lowpass";
      node.frequency.value = parameters.cutoffHz ?? (kind === "highPassFilter" ? 80 : 12_000);
      add(node);
    } else if (kind === "compressor") {
      compressor(parameters.thresholdDb ?? -18, parameters.ratio ?? 3, parameters.attackMs ?? 10, parameters.releaseMs ?? 100, 6);
    } else if (kind === "limiter") {
      compressor(parameters.thresholdDb ?? -1, 20, 1, parameters.releaseMs ?? 50, 0);
    } else if (kind === "eq") {
      for (const band of parameters.eqBands ?? []) {
        const node = ctx.createBiquadFilter();
        node.type = "peaking";
        node.frequency.value = band.frequencyHz;
        node.Q.value = band.q;
        node.gain.value = band.gainDb;
        add(node);
      }
    } else if (kind === "noiseGate" && gateReady) {
      add(new AudioWorkletNode(ctx, "raven-gate", { processorOptions: { thresholdDb: parameters.thresholdDb ?? -45, attackMs: parameters.attackMs ?? 5, releaseMs: parameters.releaseMs ?? 80 } }));
    }
  }
  return tail;
}

/** Safari on iPhone ignores an element's volume, so turning someone down needs Web Audio there. */
let volumeWorks: boolean | null = null;
export function elementVolumeWorks() {
  if (volumeWorks === null) {
    const probe = document.createElement("audio");
    probe.volume = 0.5;
    volumeWorks = probe.volume === 0.5;
  }
  return volumeWorks;
}

export interface PlayerSettings { gainDb: number; silent: boolean; chain: ProcessorChainState; ceilingDb: number }

/** Plays one received track. */
export class TrackPlayer {
  readonly element = document.createElement("audio");
  readonly analyser = newAnalyser();
  private readonly source: MediaStreamAudioSourceNode;
  private nodes: AudioNode[] = [];
  private gain: GainNode | null = null;
  private built = "";

  constructor(readonly track: MediaStreamTrack, private readonly onBlocked: () => void) {
    const stream = new MediaStream([track]);
    this.element.srcObject = stream;
    this.element.autoplay = true;
    this.element.setAttribute("playsinline", "");
    this.element.style.display = "none";
    document.body.append(this.element);
    this.source = audioContext().createMediaStreamSource(stream);
    this.source.connect(this.analyser);
  }

  /** Whether this track is heard through Web Audio rather than the element. */
  get throughGraph() {
    return this.gain !== null;
  }

  apply({ gainDb, silent, chain, ceilingDb }: PlayerSettings) {
    const needsGraph = chainIsActive(chain) || gainDb > 0.05 || (gainDb < -0.05 && !elementVolumeWorks());
    const key = needsGraph ? JSON.stringify([chain.processors, ceilingDb]) : "";
    if (key !== this.built) {
      this.tearDown();
      this.built = key;
      if (needsGraph) {
        const ctx = audioContext();
        const tail = connectChain(this.source, chain, this.nodes);
        this.gain = ctx.createGain();
        tail.connect(this.gain);
        connectChain(this.gain, { processors: [{ id: "", kind: "limiter", displayName: "", enabled: true, latencySamples: null, parameters: { thresholdDb: ceilingDb, releaseMs: 50 } }] }, this.nodes).connect(ctx.destination);
      }
    }
    if (this.gain) {
      this.gain.gain.setTargetAtTime(silent ? 0 : fromDb(gainDb), audioContext().currentTime, 0.015);
      this.element.muted = true;
    } else {
      this.element.muted = silent;
      if (elementVolumeWorks()) this.element.volume = Math.min(1, fromDb(gainDb));
    }
    void this.play();
  }

  async play() {
    if (!this.element.paused) return;
    try {
      await this.element.play();
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") this.onBlocked();
    }
  }

  async setSink(deviceId: string) {
    await (this.element as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }).setSinkId?.(deviceId).catch(() => undefined);
  }

  private tearDown() {
    for (const node of this.nodes) node.disconnect();
    this.gain?.disconnect();
    this.nodes = [];
    this.gain = null;
    this.source.disconnect();
    this.source.connect(this.analyser);
  }

  dispose() {
    this.tearDown();
    this.source.disconnect();
    this.analyser.disconnect();
    this.element.srcObject = null;
    this.element.remove();
  }
}

export interface InputSettings { gainDb: number; chain: ProcessorChainState }

/** One captured track: its level, and its processed version when a fader or effect needs one. */
export class CaptureStrip {
  readonly analyser = newAnalyser();
  private readonly source: MediaStreamAudioSourceNode;
  private nodes: AudioNode[] = [];
  private gain: GainNode | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private built = "";

  constructor(readonly raw: MediaStreamTrack) {
    this.source = audioContext().createMediaStreamSource(new MediaStream([raw]));
    this.source.connect(this.analyser);
  }

  /** The track to send. It is the microphone's own until something has to change the sound. */
  output({ gainDb, chain }: InputSettings): MediaStreamTrack {
    const needed = Math.abs(gainDb) > 0.05 || chainIsActive(chain);
    const key = needed ? JSON.stringify(chain.processors) : "";
    if (key !== this.built || (needed && !this.destination)) {
      for (const node of this.nodes) node.disconnect();
      this.gain?.disconnect();
      this.source.disconnect();
      this.source.connect(this.analyser);
      this.nodes = [];
      this.gain = null;
      this.built = key;
      if (needed) {
        const ctx = audioContext();
        // Kept across edits, so moving a slider never changes the track others receive.
        this.destination ??= ctx.createMediaStreamDestination();
        const tail = connectChain(this.source, chain, this.nodes);
        this.gain = ctx.createGain();
        this.gain.gain.value = fromDb(gainDb);
        tail.connect(this.gain);
        connectChain(this.gain, { processors: [{ id: "", kind: "limiter", displayName: "", enabled: true, latencySamples: null, parameters: { thresholdDb: -1, releaseMs: 50 } }] }, this.nodes).connect(this.destination);
      }
    }
    if (!needed) return this.raw;
    this.gain!.gain.setTargetAtTime(fromDb(gainDb), audioContext().currentTime, 0.015);
    return this.destination!.stream.getAudioTracks()[0]!;
  }

  dispose() {
    for (const node of this.nodes) node.disconnect();
    this.gain?.disconnect();
    this.source.disconnect();
    this.analyser.disconnect();
    this.raw.stop();
  }
}
