// The short sounds of src-tauri/src/audio/cues.rs, drawn with the same notes, envelopes
// and limits, so a phone and a desktop in one call sound alike.

import type { SoundCue, SoundCueSettings } from "@/lib/audio";

type Timbre = readonly (readonly [number, number])[];
interface Note { at: number; hz: number; length: number; decay: number; gain: number; timbre: Timbre }

const SOFT: Timbre = [[1, 1], [2, 0.12]];
const BELL: Timbre = [[1, 1], [2, 0.22], [3, 0.06]];
const GLASS: Timbre = [[1, 1], [4, 0.05]];
const WOOD: Timbre = [[1, 1], [2.76, 0.28], [5.4, 0.05]];
const PURE: Timbre = [[1, 1]];

const G4 = 392, D5 = 587.33, E5 = 659.26, F5 = 698.46, G5 = 783.99, A5 = 880, B5 = 987.77, C6 = 1046.5, D6 = 1174.66;
const note = (at: number, hz: number, length: number, decay: number, gain: number, timbre: Timbre): Note => ({ at, hz, length, decay, gain, timbre });

const NOTES: Record<SoundCue, Note[]> = {
  unmute: [note(0, E5, 150, 60, 0.8, SOFT), note(70, A5, 230, 90, 1, SOFT)],
  mute: [note(0, A5, 150, 60, 0.8, SOFT), note(70, E5, 230, 90, 1, SOFT)],
  message: [note(0, F5, 110, 45, 0.72, BELL), note(70, C6, 280, 110, 0.9, BELL)],
  profileKnock: [note(0, 330, 170, 38, 1, WOOD), note(150, 330, 190, 42, 0.82, WOOD)],
  shareStarted: [note(0, G5, 240, 90, 0.7, GLASS), note(55, B5, 240, 90, 0.75, GLASS), note(110, D6, 320, 120, 0.85, GLASS)],
  shareStopped: [note(0, D6, 240, 90, 0.75, GLASS), note(55, B5, 240, 90, 0.75, GLASS), note(110, G5, 320, 120, 0.85, GLASS)],
  personJoined: [note(0, G4, 420, 150, 0.85, BELL), note(95, E5, 520, 180, 0.9, BELL)],
  personLeft: [note(0, E5, 420, 150, 0.85, BELL), note(95, G4, 520, 180, 0.9, BELL)],
  entryHeadsUp: [note(0, D5, 110, 400, 1, PURE), note(110, G5, 170, 400, 1, PURE)],
  handRaised: [note(0, B5, 200, 55, 0.55, SOFT)],
};

const PEAK = 0.22;
const ATTACK_MS = 6;
const TAIL_MS = 14;

/** One cue as mono samples, peaking at `PEAK * gain`. */
export function renderCue(cue: SoundCue, rate: number, gain: number): Float32Array<ArrayBuffer> {
  const notes = NOTES[cue];
  const total = Math.ceil((Math.max(...notes.map((entry) => entry.at + entry.length)) * rate) / 1000);
  const out = new Float32Array(total);
  const attack = Math.max(1, (ATTACK_MS * rate) / 1000);
  const tail = Math.max(1, (TAIL_MS * rate) / 1000);
  for (const entry of notes) {
    const start = Math.round((entry.at * rate) / 1000);
    const length = Math.round((entry.length * rate) / 1000);
    const decay = Math.max(1, (entry.decay * rate) / 1000);
    for (let frame = 0; frame < length && start + frame < total; frame += 1) {
      let envelope = frame < attack ? 0.5 - 0.5 * Math.cos((Math.PI * frame) / attack) : Math.exp(-(frame - attack) / decay);
      const remaining = length - frame;
      if (remaining < tail) envelope *= 0.5 - 0.5 * Math.cos((Math.PI * remaining) / tail);
      let sample = 0;
      for (const [multiple, amplitude] of entry.timbre) {
        const hz = entry.hz * multiple;
        if (hz < rate / 2) sample += amplitude * Math.sin((2 * Math.PI * hz * frame) / rate);
      }
      out[start + frame]! += sample * envelope * entry.gain;
    }
  }
  const peak = out.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
  const scale = peak > 0 ? (PEAK * Math.min(1, Math.max(0, gain))) / peak : 0;
  return out.map((sample) => sample * scale);
}

export const DEFAULT_CUE_SETTINGS: SoundCueSettings = {
  enabled: true, volume: 0.7, microphone: true, knocks: true, messages: true, screenShares: true, people: true, entryHeadsUp: true, hands: true,
};

const SWITCH: Record<SoundCue, keyof SoundCueSettings> = {
  mute: "microphone", unmute: "microphone", profileKnock: "knocks", message: "messages", shareStarted: "screenShares",
  shareStopped: "screenShares", personJoined: "people", personLeft: "people", entryHeadsUp: "entryHeadsUp", handRaised: "hands",
};
const interval = (cue: SoundCue) => (cue === "mute" || cue === "unmute" ? 0 : cue === "personJoined" || cue === "personLeft" ? 900 : cue === "shareStarted" || cue === "shareStopped" ? 600 : 1500);

/** Decides whether a cue may sound now, as the native gate does. Null means it stays silent. */
export class CueGate {
  settings: SoundCueSettings = DEFAULT_CUE_SETTINGS;
  private readonly last = new Map<SoundCue, number>();

  admit(cue: SoundCue, now: number, deafened: boolean, inCall: boolean): number | null {
    const { settings } = this;
    if (!settings.enabled || settings.volume <= 0 || !settings[SWITCH[cue]]) return null;
    if (!inCall && cue !== "profileKnock" && cue !== "message" && cue !== "entryHeadsUp") return null;
    if (inCall && deafened && cue !== "mute" && cue !== "unmute") return null;
    const last = this.last.get(cue);
    if (last !== undefined && now - last < interval(cue)) return null;
    this.last.set(cue, now);
    return settings.volume * settings.volume;
  }
}
