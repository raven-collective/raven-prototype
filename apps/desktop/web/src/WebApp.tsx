import { useEffect, useState } from "react";
import { MobileNativeShell } from "@/mobileNative/MobileNativeShell";
import { RavenShellV1 } from "@/shells/RavenShellV1";
import { createWebCallHost, inCall, onCallEnded } from "./native/callHost";
import { WebNotices } from "./WebNotices";

/** Room for desktop's sidebar, panel and dock side by side. */
const WIDE = "(min-width: 900px) and (min-height: 480px)";

/** Desktop's layout where it fits, the phone's where it doesn't. Turning a tablet changes it, but never during a call, which changing it would end. */
function useWide() {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  useEffect(() => {
    const query = matchMedia(WIDE);
    const follow = () => {
      if (!inCall()) setWide(query.matches);
    };
    query.addEventListener("change", follow);
    const stop = onCallEnded(follow);
    return () => {
      query.removeEventListener("change", follow);
      stop();
    };
  }, []);
  return wide;
}

export function WebApp() {
  const [callHost] = useState(createWebCallHost);
  const wide = useWide();
  if (!wide) return <MobileNativeShell callHost={callHost} notice={<WebNotices />} />;
  return (
    <>
      <RavenShellV1 callHost={callHost} />
      <WebNotices floating />
    </>
  );
}
