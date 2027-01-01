// Which track each picture on screen shows. The stage asks for a stream by the address the
// desktop app would use; here the address only names a track this page already has.

import type { LocalVideoTrack, RemoteVideoTrack } from "livekit-client";

export const STREAM_BASE = "raven-web:";
export type Picture = LocalVideoTrack | RemoteVideoTrack | MediaStreamTrack;

const pictures = new Map<string, Picture>();
const listeners = new Set<() => void>();

export function setPicture(id: string, picture: Picture | null) {
  if ((pictures.get(id) ?? null) === picture) return;
  if (picture) pictures.set(id, picture);
  else pictures.delete(id);
  for (const listener of [...listeners]) listener();
}
export function pictureAt(src: string): Picture | null {
  return pictures.get(src.slice(STREAM_BASE.length + 1).replace(/\.mjpg$/, "")) ?? null;
}
export function onPicturesChanged(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
