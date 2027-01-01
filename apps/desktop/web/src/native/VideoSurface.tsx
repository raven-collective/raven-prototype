import { useEffect, useRef, useSyncExternalStore } from "react";
import { onPicturesChanged, pictureAt } from "./pictures";

type VideoSurfaceProps = {
  src: string;
  className?: string;
  onFirstFrame?: () => void;
  onFrameSize?: (width: number, height: number) => void;
  onStreamError?: () => void;
};

/** A still copy of what a surface inside `host` is showing, or null when there is none. */
export function snapshotVideo(host: Element): HTMLCanvasElement | null {
  const surface = host.querySelector<HTMLVideoElement>("[data-video-surface]");
  if (!surface?.videoWidth) return null;
  const copy = document.createElement("canvas");
  copy.width = surface.videoWidth;
  copy.height = surface.videoHeight;
  copy.getContext("2d")?.drawImage(surface, 0, 0);
  return copy;
}

/** The browser's version of components/media/VideoSurface: the same picture from a <video>. */
export function VideoSurface({ src, className, onFirstFrame, onFrameSize, onStreamError }: VideoSurfaceProps) {
  const element = useRef<HTMLVideoElement>(null);
  const picture = useSyncExternalStore(onPicturesChanged, () => pictureAt(src));
  const callbacks = useRef({ onFirstFrame, onFrameSize, onStreamError });
  callbacks.current = { onFirstFrame, onFrameSize, onStreamError };

  useEffect(() => {
    const video = element.current;
    if (!video || !picture) return;
    let first = true;
    const size = () => video.videoWidth && callbacks.current.onFrameSize?.(video.videoWidth, video.videoHeight);
    const playing = () => {
      size();
      if (!first || !video.videoWidth) return;
      first = false;
      callbacks.current.onFirstFrame?.();
    };
    const resume = () => document.visibilityState === "visible" && void video.play().catch(() => undefined);
    video.addEventListener("resize", size);
    video.addEventListener("playing", playing);
    video.addEventListener("loadeddata", playing);
    document.addEventListener("visibilitychange", resume);
    // LiveKit sizes what it asks for to the elements a track is attached to.
    if (picture instanceof MediaStreamTrack) video.srcObject = new MediaStream([picture]);
    else picture.attach(video);
    resume();
    return () => {
      video.removeEventListener("resize", size);
      video.removeEventListener("playing", playing);
      video.removeEventListener("loadeddata", playing);
      document.removeEventListener("visibilitychange", resume);
      if (!(picture instanceof MediaStreamTrack)) picture.detach(video);
      video.srcObject = null;
    };
  }, [picture]);

  return <video ref={element} data-video-surface muted playsInline autoPlay disablePictureInPicture className={className} />;
}
