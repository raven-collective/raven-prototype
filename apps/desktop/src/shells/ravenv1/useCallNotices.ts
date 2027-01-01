import { useEffect, useMemo, useRef } from "react";
import { toast } from "@/components/ui/toast";
import { audioCommands } from "@/lib/audio";
import { raisedHandSupported } from "@/lib/callState";
import { callLimit, limitNotice, type CallLimit } from "@/lib/roomAccessView";
import { handCueStep, INITIAL_HAND_CUE_STATE } from "@/lib/soundCues";
import { ownVoiceAccess } from "./ownAccess";
import type { RavenShellData } from "./state";
import type { RavenMediaAdapterState } from "./useRavenMediaAdapter";

/** How long a limit has to hold before it is named (see `limitSettles`). */
const LIMIT_SETTLE_MS = 1500;

/** What you have to hear of in a call wherever you are in Raven: a raised hand, and what a moderator changed for you. */
export function useCallNotices(data: RavenShellData, media: RavenMediaAdapterState) {
  const connected = media.phase === "connected" && media.activeNestId != null;
  const activeSession = media.activeNestId ? data.getActiveSession(media.activeNestId) ?? null : null;

  // A soft note when someone else raises their hand. Lowering is silent, and hands already
  // up when you arrive are not news.
  const handCueRef = useRef(INITIAL_HAND_CUE_STATE);
  const othersRaised = useMemo(() => {
    if (!connected || !activeSession || !raisedHandSupported(activeSession)) return null;
    return new Set(activeSession.participants.filter((participant) => participant.userId !== data.user?.id && (participant.handOrder ?? 0) > 0).map((participant) => participant.userId));
  }, [activeSession, connected, data.user?.id]);
  useEffect(() => {
    const { state, cue } = handCueStep(handCueRef.current, { nestId: connected ? media.activeNestId : null, raised: othersRaised });
    handCueRef.current = state;
    if (cue) void audioCommands.playSoundCue("handRaised").catch(() => undefined);
  }, [connected, media.activeNestId, othersRaised]);

  // Told once, when it changes. Joining while already limited shows in the dock instead.
  const { localListenOnly, localServerMuted, localServerDeafened } = media;
  const limit = callLimit({ listenOnly: localListenOnly, muted: localServerMuted, deafened: localServerDeafened });
  // LiveKit says at once that publishing was taken away or given back; why follows when the
  // call is fetched again. With room access both have to be in before naming a reason.
  const limitSettles = Boolean(media.activeNestId && ownVoiceAccess(data, media.activeNestId));
  const toldLimitRef = useRef<CallLimit | null>(null);
  useEffect(() => {
    if (!connected || toldLimitRef.current === null) {
      toldLimitRef.current = connected ? limit : null;
      return;
    }
    if (limit === toldLimitRef.current) return;
    const tell = () => {
      const notice = limitNotice(toldLimitRef.current ?? "none", limit);
      toldLimitRef.current = limit;
      if (notice) toast(notice);
    };
    if (!limitSettles) {
      tell();
      return;
    }
    const timer = window.setTimeout(tell, LIMIT_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [connected, limit, limitSettles]);
}
