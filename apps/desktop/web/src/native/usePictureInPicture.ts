import { useCallback, useEffect, useRef, useState } from "react";
import { pipKey, type PipTarget } from "@/lib/pictureInPicture";
import { pictureAt, STREAM_BASE } from "./pictures";
import { streamIdFor } from "./video";

const NONE: ReadonlySet<string> = new Set();
type PipVideo = HTMLVideoElement & { webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture") => void };

/** The browser's own picture in picture: one video at a time, kept over other apps. */
export function usePictureInPicture(activeNestId: string | null, onOpenFailed: (message: string) => void) {
  const [keys, setKeys] = useState<ReadonlySet<string>>(NONE);
  const shown = useRef<PipVideo | null>(null);

  const end = useCallback(() => {
    const video = shown.current;
    shown.current = null;
    setKeys(NONE);
    if (!video) return;
    if (document.pictureInPictureElement === video) void document.exitPictureInPicture().catch(() => undefined);
    else video.webkitSetPresentationMode?.("inline");
    video.srcObject = null;
    video.remove();
  }, []);

  const open = useCallback((target: PipTarget) => {
    end();
    const id = streamIdFor(target.participantId, target.source);
    const picture = id ? pictureAt(`${STREAM_BASE}/${id}.mjpg`) : null;
    if (!picture) return onOpenFailed("That video is not playing any more.");
    const video: PipVideo = document.createElement("video");
    shown.current = video;
    video.muted = true;
    video.playsInline = true;
    video.style.cssText = "position:fixed;right:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none";
    video.srcObject = new MediaStream([picture instanceof MediaStreamTrack ? picture : picture.mediaStreamTrack]);
    document.body.append(video);
    const closed = () => shown.current === video && end();
    video.addEventListener("leavepictureinpicture", closed);
    video.addEventListener("webkitpresentationmodechanged", () => (video as PipVideo & { webkitPresentationMode?: string }).webkitPresentationMode === "inline" && closed());
    const ready = new Promise<void>((resolve) => (video.readyState >= 1 ? resolve() : video.addEventListener("loadedmetadata", () => resolve(), { once: true })));
    void video.play().then(() => ready).then(async () => {
      if (video.requestPictureInPicture) await video.requestPictureInPicture();
      else if (video.webkitSetPresentationMode) video.webkitSetPresentationMode("picture-in-picture");
      else throw new Error("unsupported");
      setKeys(new Set([pipKey(target)]));
    }).catch(() => {
      end();
      onOpenFailed("This browser could not open picture in picture. The video stays in the call.");
    });
  }, [end, onOpenFailed]);

  useEffect(() => {
    if (!activeNestId) end();
  }, [activeNestId, end]);

  return { keys, open, close: end };
}
