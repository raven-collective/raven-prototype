import { useEffect } from "react";
import type { CallHost } from "@/lib/callHost";
import { useChat } from "@/shells/ravenv1/useChat";
import { listenOnlyIn } from "@/shells/ravenv1/ownAccess";
import { useDeafenedPeople } from "@/shells/ravenv1/useDeafenedPeople";
import { useNestEntry } from "@/shells/ravenv1/useNestEntry";
import { useOutsideReport } from "@/shells/ravenv1/useOutsideReport";
import { useRavenMediaAdapter } from "@/shells/ravenv1/useRavenMediaAdapter";
import { useRavenShellData } from "@/shells/ravenv1/useRavenShellData";
import { useTransferConnection } from "@/lib/files/useFiles";
import { isAndroid } from "./platform";
import { followReachable } from "./reachable";

/** The same data, media, Nest entry and chat owners the desktop shell composes, with the
 * MobileNative call host. */
export function useMobileNativeApp(callHost: CallHost) {
  const data = useRavenShellData();
  const media = useRavenMediaAdapter(data.refresh, {
    alwaysJoinMuted: data.preferences.alwaysJoinMuted,
    joinWithCameraOff: data.preferences.joinWithCameraOff,
    joinWithoutScreenSharing: data.preferences.joinWithoutScreenSharing,
    nestLabel: data.labels.nestSingular,
    rtcServerUrl: data.serverProperties.rtcServerUrl,
    voiceFirstEntry: data.serverProperties.properties.voiceFirstEntry === true,
    presenceState: data.presence?.state,
    presenceReachability: data.presence?.reachability,
    localUserId: data.user?.id,
    listenOnlyIn: (nestId) => listenOnlyIn(data, nestId),
    callHost,
  });
  const entry = useNestEntry(
    data.joinNest,
    media.joinMediaSession,
    media.cancelMediaJoin,
    data.serverProperties.properties.heldNestEntry,
  );
  const callNestId = media.phase === "connected" && !media.reconnecting ? media.activeNestId : null;
  useOutsideReport({
    nestId: callNestId,
    outside: callNestId ? data.getNest(callNestId)?.outside : undefined,
    speaking: Boolean(data.user && media.speakingActivity[data.user.id]?.speaking),
    muted: !media.localMicEnabled,
    camera: media.cameraStatus === "live",
    screen: media.screenShareStatus === "live",
  });
  // Before chat: files left from the last time are handed over as soon as chat has started.
  useTransferConnection(data);
  const chat = useChat(data);
  useDeafenedPeople(media.activeNestId ? data.getActiveSession(media.activeNestId) : null);
  // Signing out ends the call, so no microphone stays published behind the sign-in screen.
  const signedIn = Boolean(data.user);
  useEffect(() => (signedIn && isAndroid ? followReachable() : undefined), [signedIn]);
  useEffect(() => {
    if (signedIn || !media.activeNestId) return;
    void media.leaveMediaSession().catch(() => undefined);
  }, [signedIn, media.activeNestId, media.leaveMediaSession]);

  return { data, media, entry, chat };
}
