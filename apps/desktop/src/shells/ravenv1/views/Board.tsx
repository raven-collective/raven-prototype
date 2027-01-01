import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { MessageText, type MentionContext } from "@/components/chat/MessageText";
import type { TreeEvent, TreeNote, TreeRule } from "@/lib/api";
import { eventWhen, repeatText } from "@/lib/events";
import { boardTime } from "@/lib/notes";
import { cn } from "@/lib/utils";
import { RuleIcon } from "./HouseRules";

const FOLDED_KEY = "raven.boardFolded";

/** What is folded, on this computer: a space's announcements by its id, its rules by "id:rules". */
function readFolded(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeFolded(key: string, folded: boolean) {
  try {
    const rest = readFolded().filter((id) => id !== key);
    localStorage.setItem(FOLDED_KEY, JSON.stringify(folded ? [...rest, key] : rest));
  } catch {
    // Without storage it is simply open again next time.
  }
}

/** Whether writing starts in a right-to-left script, so a note's own lines follow its words. */
const startsRightToLeft = (text: string) => /^[^A-Za-z\u00C0-\u024F\u0590-\u08FF]*[\u0590-\u08FF]/.test(text);

/** Events shown before the rest are asked for. */
const EVENTS_SHOWN = 4;

/** Whether one part of a space's board is folded, remembered on this computer. */
function useFolded(key: string): [boolean, () => void] {
  const [folded, setFolded] = useState(() => readFolded().includes(key));
  return [
    folded,
    () => {
      writeFolded(key, !folded);
      setFolded(!folded);
    },
  ];
}

const FOLD_BUTTON = "flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

/**
 * What the space has to say, above its rooms. Folded it keeps its first line, so it can
 * still be recognised. Each announcement reads in the direction it is written in.
 */
export function Announcements({ spaceId, notes, mentions }: { spaceId: string; notes: TreeNote[]; mentions: MentionContext }) {
  const [folded, toggle] = useFolded(spaceId);
  if (!notes.length) return null;
  const more = notes.length - 1;
  const Chevron = folded ? ChevronDown : ChevronUp;
  return (
    <section aria-label="Announcements" data-rv="board" className="flex items-start gap-2 rounded-panel bg-secondary/50 py-3 pl-4 pr-2">
      <div className={cn("min-w-0 flex-1", folded ? "flex items-baseline gap-2 py-0.5" : "space-y-4 py-0.5")}>
        {folded ? (
          <>
            <MessageText body={notes[0].title} mentions={mentions} className="min-w-0 truncate text-body font-medium" />
            {more ? <span className="shrink-0 text-small text-muted-foreground">and {more} more</span> : null}
          </>
        ) : (
          notes.map((note) => (
            <article key={note.id} dir={startsRightToLeft(note.title) ? "rtl" : "ltr"} className="min-w-0">
              <MessageText body={note.title} mentions={mentions} className="text-title-sm font-semibold" />
              {note.description ? <MessageText body={note.description} mentions={mentions} className="mt-1 max-w-[70ch] text-body text-muted-foreground" /> : null}
              {note.endsAt ? (
                <p className="mt-1 text-caption text-muted-foreground">
                  <bdi dir="ltr">Until {boardTime(note.endsAt)}</bdi>
                </p>
              ) : null}
            </article>
          ))
        )}
      </div>
      <button type="button" aria-expanded={!folded} aria-label={folded ? "Show announcements" : "Fold announcements"} onClick={toggle} className={FOLD_BUTTON}>
        <Chevron className="h-4 w-4" aria-hidden />
      </button>
    </section>
  );
}

/** What is coming up, pinned events first, then the soonest. */
export function ComingUp({ events, mentions, onOpenEvent }: { events: TreeEvent[]; mentions: MentionContext; onOpenEvent: (event: TreeEvent) => void }) {
  const [all, setAll] = useState(false);
  if (!events.length) return null;
  const shown = all ? events : events.slice(0, EVENTS_SHOWN);
  return (
    <section aria-label="Coming up">
      <h2 className="flex h-8 items-center px-2.5 text-body font-semibold">Coming up</h2>
      <ul className="space-y-1">
        {shown.map((event) => {
          const repeats = repeatText(event.rrule);
          return (
            <li key={event.id}>
              <button type="button" onClick={() => onOpenEvent(event)} className="block w-full rounded-control px-2.5 py-1.5 text-left transition-colors hover:bg-secondary">
                <bdi dir="auto" className="block truncate text-left text-body">{event.title}</bdi>
                <span className="block text-caption text-muted-foreground">
                  <bdi>{eventWhen(event)}</bdi>
                  {repeats ? ` · ${repeats}` : null}
                </span>
              </button>
              {event.description ? <MessageText body={event.description} mentions={mentions} className="px-2.5 text-small text-muted-foreground" /> : null}
              {event.hostName ? <p className="px-2.5 text-caption text-muted-foreground">Hosted by <bdi>{event.hostName}</bdi></p> : null}
            </li>
          );
        })}
      </ul>
      {events.length > EVENTS_SHOWN ? (
        <button type="button" aria-expanded={all} onClick={() => setAll((open) => !open)} className="ml-2.5 mt-1 rounded-chip text-small text-muted-foreground transition-colors hover:text-foreground">
          {all ? "Show fewer" : `Show ${events.length - EVENTS_SHOWN} more`}
        </button>
      ) : null}
    </section>
  );
}

/** The house rules, which fold once they are known. */
export function HouseRules({ spaceId, rules }: { spaceId: string; rules: TreeRule[] }) {
  const [folded, toggle] = useFolded(`${spaceId}:rules`);
  if (!rules.length) return null;
  return (
    <section aria-label="House rules">
      <h2>
        <button type="button" aria-expanded={!folded} onClick={toggle} className="flex h-8 w-full items-center gap-2 rounded-control px-2.5 text-left text-body font-semibold transition-colors hover:bg-secondary">
          <span className="flex-1">House rules</span>
          {folded ? <span className="text-small font-normal text-muted-foreground">{rules.length}</span> : null}
          <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", !folded && "rotate-180")} aria-hidden />
        </button>
      </h2>
      {folded ? null : (
        <ul className="space-y-2 px-2.5 pt-1">
          {rules.map((rule) => (
            <li key={rule.id} className="flex items-start gap-2.5">
              <RuleIcon id={rule.icon} className="mt-0.5" />
              <bdi dir="auto" className="min-w-0 flex-1 text-left text-body text-muted-foreground">{rule.text}</bdi>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
