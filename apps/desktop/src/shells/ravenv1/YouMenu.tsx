import { useState } from "react";
import { ArrowLeftRight, Check, Coffee, LogOut, Settings, Smile, UserPlus, UserRound } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { ConfirmDialog } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { accountCaption, type SavedAccount } from "@/lib/accounts";
import { api } from "@/lib/api";
import { activityLine, statusClearsLine } from "@/lib/status";
import { cn } from "@/lib/utils";
import { AccountSummary, PresenceDot } from "./atoms";
import { revealSettingsItem } from "./settingsSearch";
import { displayNameFor, PRESENCE, presenceFromApi, SELECTABLE_PRESENCES, type RavenShellData, type RavenView } from "./state";
import { StatusDialog } from "./StatusDialog";
import type { RavenMediaAdapterState } from "./useRavenMediaAdapter";

/** What the switch confirm is about to do once the call has been left. */
type PendingSwitch = { kind: "switch"; account: SavedAccount } | { kind: "add" } | null;

/** You and how you appear: presence, status, "Back in a bit", accounts and signing out. */
export function YouMenu({ data, media, compact = false, onNavigate }: {
  data: RavenShellData;
  media: RavenMediaAdapterState;
  /** Only the picture, opening downwards: the phone's header. */
  compact?: boolean;
  onNavigate: (view: RavenView) => void;
}) {
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const presence = presenceFromApi(data.presence);
  const selfName = data.user ? displayNameFor(data.user) : "You";
  const connected = media.phase === "connected" && media.activeNestId != null;
  const activeNest = media.activeNestId ? data.getNest(media.activeNestId) : undefined;
  const leaveName = activeNest?.name ?? data.labels.nestSingular.toLowerCase();

  // Switching reloads the page, so a call is left first. Outside a call it is immediate.
  const requestSwitch = (next: NonNullable<PendingSwitch>) => {
    if (media.activeNestId) setPendingSwitch(next);
    else runSwitch(next);
  };
  const runSwitch = (next: NonNullable<PendingSwitch>) => {
    if (next.kind === "switch") data.switchAccount(next.account);
    else data.addAccount();
  };
  const confirmSwitch = async () => {
    const next = pendingSwitch;
    setPendingSwitch(null);
    if (!next) return;
    try {
      await media.leaveMediaSession();
    } catch (error) {
      toast({
        title: `Couldn’t leave ${leaveName}`,
        description: error instanceof Error ? error.message : typeof error === "string" ? error : undefined,
        tone: "error",
      });
      return;
    }
    runSwitch(next);
  };
  const ownLine = data.status?.text ?? "";
  const ownActivity = activityLine(data.status);
  const ownCaption = presence === "invisible" && (ownLine || data.status?.emoji || ownActivity)
    ? "Hidden while you’re Invisible"
    : ownLine || data.status?.emoji
      ? [ownActivity && `And “${ownActivity}”`, statusClearsLine(data.status?.clearsAt, new Date())].filter(Boolean).join(" · ")
      : ownActivity
        ? `Others see “${ownActivity}”`
        : "";
  const pendingSwitchName = pendingSwitch?.kind === "switch"
    ? pendingSwitch.account.displayName || pendingSwitch.account.username
    : "";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${selfName}, ${PRESENCE[presence].label}. Change how you appear`}
            className={cn(
            "flex h-11 items-center rounded-card transition-colors hover:bg-secondary data-[state=open]:bg-secondary",
            compact ? "w-11 shrink-0 justify-center" : "min-w-0 max-w-[240px] gap-2.5 pl-1.5 pr-3 text-left",
          )}
          >
            <span className="relative shrink-0">
              <Avatar name={selfName} person={data.user?.id} src={data.user ? api.userAvatarUrl(data.user.id, data.user.updatedAt) : undefined} className="h-8 w-8" />
              <PresenceDot presence={presence} avatarBadge surface="canvas" className="absolute -bottom-px -right-px" />
            </span>
            {compact ? null : (
            <span className="min-w-0">
              <span className="block truncate text-small font-medium">{selfName}</span>
              <span className="block truncate text-caption text-muted-foreground">{PRESENCE[presence].label}</span>
            </span>
            )}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side={compact ? "bottom" : "top"} align={compact ? "end" : "start"} className="w-[260px]">
          <DropdownMenuLabel>How you appear</DropdownMenuLabel>
          {SELECTABLE_PRESENCES.map((value) => (
            <DropdownMenuItem key={value} onSelect={() => void data.setPresence(value).catch(() => undefined)}>
              <span className="flex w-4 justify-center"><PresenceDot presence={value} surface="popover" /></span>
              <span className="flex-1">{PRESENCE[value].label}</span>
              {value === presence ? <Check className="text-foreground" /> : null}
            </DropdownMenuItem>
          ))}
          {data.statusSupported ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setStatusOpen(true)}>
                <span className="flex w-4 justify-center">
                  {data.status?.emoji ? <span className="text-small leading-none">{data.status.emoji}</span> : <Smile className="h-3.5 w-3.5 text-muted-foreground" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{ownLine || (data.status?.emoji ? "Your status" : "Set a status…")}</span>
                  {ownCaption ? <span className="block truncate text-caption text-muted-foreground">{ownCaption}</span> : null}
                </span>
              </DropdownMenuItem>
            </>
          ) : null}
          {connected && media.awaySupported ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void media.setAway(!media.localAway)}>
                <span className="flex w-4 justify-center"><Coffee className="h-3.5 w-3.5 text-muted-foreground" /></span>
                <span className="flex-1">
                  <span className="block">Back in a bit</span>
                  <span className="block text-caption text-muted-foreground">
                    {media.localAway ? "Everyone here sees it until you talk or unmute." : "Tell everyone here. It clears when you talk or unmute."}
                  </span>
                </span>
                {media.localAway ? <Check className="text-foreground" /> : null}
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <ArrowLeftRight className="text-muted-foreground" />
              Switch account
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-[280px]">
              {data.savedAccounts.map((account) => {
                const active = account.serverUrl === api.getBaseUrl() && account.sessionId === api.getSessionId();
                const name = account.displayName || account.username;
                return (
                  <div key={`${account.serverUrl}|${account.sessionId}`} className="group flex items-center">
                    <DropdownMenuItem
                      className="min-w-0 flex-1"
                      onSelect={() => { if (!active) requestSwitch({ kind: "switch", account }); }}
                    >
                      <AccountSummary account={account} accounts={data.savedAccounts} active={active} />
                      {active ? <Check className="text-foreground" /> : null}
                    </DropdownMenuItem>
                    {active ? null : (
                      <DropdownMenuItem
                        className="w-8 shrink-0 justify-center px-0 text-muted-foreground opacity-0 focus:opacity-100 [@media(hover:none)]:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
                        aria-label={`Sign out of ${name} on ${accountCaption(account, data.savedAccounts).server}`}
                        title="Sign out"
                        onSelect={() => void data.forgetAccount(account).catch(() => undefined)}
                      >
                        <LogOut />
                      </DropdownMenuItem>
                    )}
                  </div>
                );
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => requestSwitch({ kind: "add" })}>
                <UserPlus className="text-muted-foreground" />
                Add an account
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {data.user ? (
            <DropdownMenuItem onSelect={() => onNavigate({ kind: "user", id: data.user!.id })}>
              <UserRound className="text-muted-foreground" />
              Your profile
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => onNavigate({ kind: "settings" })}>
            <Settings className="text-muted-foreground" />
            Settings
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={data.logout}>
            <LogOut className="text-muted-foreground" />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {data.statusSupported ? (
        <StatusDialog
          open={statusOpen}
          onOpenChange={setStatusOpen}
          data={data}
          onChooseSpaces={() => {
            setStatusOpen(false);
            onNavigate({ kind: "settings", section: "status" });
            revealSettingsItem("status", { section: `${data.labels.treePlural} that see it` });
          }}
        />
      ) : null}

      <ConfirmDialog
        open={pendingSwitch != null && media.activeNestId != null}
        onOpenChange={(open) => { if (!open) setPendingSwitch(null); }}
        title={pendingSwitch?.kind === "switch" ? `Switch to ${pendingSwitchName}?` : "Add an account?"}
        description={`Switching leaves ${leaveName}. You can join again from ${data.serverProperties.name || "this server"} later.`}
        confirmLabel="Switch"
        cancelLabel="Stay"
        focusCancel
        onConfirm={confirmSwitch}
      />
    </>
  );
}
