import { useEffect, useState } from "react";
import { Share, Volume2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isAppleMobile, isInstalled } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { AUDIO_BLOCKED_EVENT, startAudio } from "./native/audio";
import { listen } from "./native/bus";

const INSTALL_DISMISSED_KEY = "raven.web.installDismissed";

/** What only a browser has to say: sound it holds back until a tap, and how to keep Raven on an iPhone. */
export function WebNotices({ floating = false }: { floating?: boolean }) {
  const [blocked, setBlocked] = useState(false);
  const [installHint, setInstallHint] = useState(() => isAppleMobile && !isInstalled() && !localStorage.getItem(INSTALL_DISMISSED_KEY));
  useEffect(() => {
    const stop = listen<boolean>(AUDIO_BLOCKED_EVENT, (event) => setBlocked(event.payload));
    return () => void stop.then((unlisten) => unlisten());
  }, []);

  const shell = floating
    ? "fixed left-1/2 top-12 z-[70] w-max max-w-[min(420px,calc(100vw-2rem))] -translate-x-1/2 rounded-card bg-popover shadow-raised"
    : "mx-1.5 mb-1.5 shrink-0 rounded-card bg-secondary/60";

  if (blocked) {
    return (
      <div role="alert" className={cn(shell, "flex items-center gap-3 p-2 pl-3")}>
        <p className="min-w-0 flex-1 text-small">Your browser is holding back the sound of this call.</p>
        <Button className="shrink-0" onClick={() => void startAudio().then(() => setBlocked(false)).catch(() => undefined)}>
          <Volume2 className="h-4 w-4" />Hear the call
        </Button>
      </div>
    );
  }
  if (!installHint) return null;
  return (
    <div className={cn(shell, "flex items-start gap-2 py-2 pl-3 pr-1")}>
      <p className="min-w-0 flex-1 py-1 text-small">
        To hear of knocks and messages while Raven is closed, add Raven to your home screen: tap <Share className="inline h-4 w-4 align-text-bottom" aria-label="Share" />, then <span className="font-medium">Add to Home Screen</span>.
      </p>
      <Button
        size="icon"
        variant="ghost"
        className="shrink-0"
        aria-label="Dismiss"
        onClick={() => {
          localStorage.setItem(INSTALL_DISMISSED_KEY, "1");
          setInstallHint(false);
        }}
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  );
}
