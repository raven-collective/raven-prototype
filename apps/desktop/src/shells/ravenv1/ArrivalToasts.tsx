import { useEffect, useMemo, useRef } from "react";
import { Hand, Loader2 } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { api } from "@/lib/api";
import { audioCommands } from "@/lib/audio";
import { connectedPeerIds } from "@/lib/callArrivals";
import { cn } from "@/lib/utils";
import type { RavenShellData } from "./state";
import { useEntryToasts } from "./useEntryToasts";
import type { RavenMediaAdapterState } from "./useRavenMediaAdapter";

/** Who is on their way into your call: a soft chime, and their name until they are really here. */
export function ArrivalToasts({ data, media, className }: { data: RavenShellData; media: RavenMediaAdapterState; className?: string }) {
  // Heads-up for the room this client is in: a short chime per arrival.
  const activeEntryNotices = useMemo(
    () => data.entryNotices.filter((notice) => notice.nestId === media.activeNestId),
    [data.entryNotices, media.activeNestId],
  );
  const chimedNoticesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const current = new Set(activeEntryNotices.map((notice) => `${notice.actorId}:${notice.receivedAt}`));
    for (const key of current) {
      if (chimedNoticesRef.current.has(key)) continue;
      void audioCommands.playUiSound("knock").catch(() => undefined);
    }
    chimedNoticesRef.current = current;
  }, [activeEntryNotices]);
  // The toast keeps people inside told until the joiner is really here: the same
  // "connected" the room view and the overlay use.
  const activeSession = media.activeNestId ? data.getActiveSession(media.activeNestId) : null;
  const activeConnectedPeers = useMemo(
    () => connectedPeerIds({ session: activeSession, audioState: media.audioState, videoState: media.videoState }),
    [activeSession, media.audioState, media.videoState],
  );
  const entryToasts = useEntryToasts(activeEntryNotices, activeConnectedPeers);
  if (entryToasts.length === 0) return null;
  return (
    <div className={cn("pointer-events-none fixed left-1/2 z-[70] flex -translate-x-1/2 flex-col items-center gap-2", className)} role="status" aria-live="polite">
      {entryToasts.map(({ notice, phase }) => (
        <div
          key={`${notice.actorId}:${notice.receivedAt}`}
          className="flex animate-pop-in items-center gap-2.5 rounded-full bg-popover py-1.5 pl-1.5 pr-4 text-small text-popover-foreground shadow-raised"
        >
          <Avatar name={notice.actorName} person={notice.actorId} src={api.userAvatarUrl(notice.actorId)} className="h-6 w-6" />
          <span>
            <span className="font-medium">{notice.actorName}</span> {phase === "connecting" ? "is connecting…" : "is about to join"}
          </span>
          {phase === "connecting" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
          ) : (
            <Hand className="h-3.5 w-3.5 text-muted-foreground" />
          )}
        </div>
      ))}
    </div>
  );
}
