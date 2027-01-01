import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { onBackButtonPress } from "@tauri-apps/api/app";
import { type LucideIcon, ChevronLeft, ChevronUp, Hand, Headphones, HeadphoneOff, Home, LayoutGrid, Loader2, Mic, MicOff, MonitorUp, PhoneOff, Search, Settings, SlidersHorizontal, Users, Video, VideoOff } from "lucide-react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ScreenSharePickerDialog } from "@/components/nest/VideoPickers";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Toaster, toast } from "@/components/ui/toast";
import type { CallHost } from "@/lib/callHost";
import { callVoteHeadline } from "@/lib/callVote";
import { serverTakesFiles } from "@/lib/files/limits";
import { accountsOffered } from "@/lib/invites";
import { useTalkingWhileMuted } from "@/lib/mutedSpeech";
import { capabilitiesOf } from "@/lib/permissions";
import { closeTopLayer, useLayerOpen } from "@/lib/openLayer";
import { isWeb } from "@/lib/platform";
import { LISTEN_ONLY_TITLE } from "@/lib/roomAccessView";
import type { RavenUpdater } from "@/lib/updater";
import { cn } from "@/lib/utils";
import { ArrivalToasts } from "@/shells/ravenv1/ArrivalToasts";
import { LiveDot } from "@/shells/ravenv1/atoms";
import { CameraMenu, MicMenu, OutputMenu } from "@/shells/ravenv1/DeviceDock";
import { NetworkActivityIndicator } from "@/shells/ravenv1/NetworkActivityIndicator";
import { DockEntry } from "@/shells/ravenv1/DockEntry";
import { useShowHand } from "@/shells/ravenv1/dockLayout";
import { RegionFallback } from "@/shells/ravenv1/RegionFallback";
import { RoomKnockToasts } from "@/shells/ravenv1/RoomKnockToasts";
import { focusGlobalSearch } from "@/shells/ravenv1/searchFocus";
import { SidebarGoTo } from "@/shells/ravenv1/SidebarGoTo";
import { peopleWaiting, roomsWithNew } from "@/shells/ravenv1/sidebarLens";
import { SidebarPeople } from "@/shells/ravenv1/SidebarPeople";
import { SidebarSpaces } from "@/shells/ravenv1/SidebarSpaces";
import { ChoosePassword, ShellLogin } from "@/shells/ravenv1/SignIn";
import type { RavenShellData, RavenView } from "@/shells/ravenv1/state";
import { ReachingYouButton } from "@/shells/ravenv1/TopBar";
import { useCallNotices } from "@/shells/ravenv1/useCallNotices";
import { useChatState } from "@/shells/ravenv1/useChat";
import { useLostRoom } from "@/shells/ravenv1/useLostRoom";
import { useMessageNotifications } from "@/shells/ravenv1/useMessageNotifications";
import { useNetworkActivity } from "@/shells/ravenv1/useNetworkActivity";
import type { RavenMediaAdapterState } from "@/shells/ravenv1/useRavenMediaAdapter";
import { useRoomJoin } from "@/shells/ravenv1/useRoomJoin";
import { UserSettingsNav } from "@/shells/ravenv1/UserSettings";
import { useSidebarPeople } from "@/shells/ravenv1/useSidebarPeople";
import { MainView } from "@/shells/ravenv1/views";
import { NameDialog } from "@/shells/ravenv1/views/dialogs";
import { RoomSettingsHost } from "@/shells/ravenv1/views/RoomSettingsDialog";
import { TreeSettingsNav } from "@/shells/ravenv1/views/TreeSettingsView";
import { YouMenu } from "@/shells/ravenv1/YouMenu";
import { createMobileNativeCallHost } from "./callHost";
import { mobileNativeCommands } from "./media";
import { usePhoneUpdater } from "./updates";
import { isTab, useMobileNativeNavigation, type MobileView } from "./navigation";
import { subscribeOpenRequests } from "./openRequests";
import { useMobileNativeApp } from "./useMobileNativeApp";

const HOME_VIEW: RavenView = { kind: "home" };

/** The phone layout over the same app, chat, entry and call owners as desktop: the Android
 * app, and the web app on a small screen. Views shared with desktop are reused until a
 * screen needs its own mobile design; that screen then moves into this folder. */
export function MobileNativeShell({ callHost: givenHost, notice }: {
  /** The web app's. Without it, the Android app's own. */
  callHost?: CallHost;
  /** What the platform has to say above the page, such as how to install the web app. */
  notice?: ReactNode;
}) {
  const [callHost] = useState(() => givenHost ?? createMobileNativeCallHost());
  const { data, media, entry, chat } = useMobileNativeApp(callHost);
  const updater = usePhoneUpdater();

  // Marks the document for phone-only styles without a module-level side effect.
  useLayoutEffect(() => {
    document.body.dataset.platform = isWeb ? "web" : "android";
  }, []);

  // The server can refuse an old client.
  useEffect(() => {
    void updater.checkCompatibility().catch(() => undefined);
  }, [data.apiServerUrl, updater.checkCompatibility]);

  if (data.loading) {
    return (
      <MobileNativeScreen>
        <div className="flex flex-1 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin" aria-label="Opening Raven" /></div>
      </MobileNativeScreen>
    );
  }
  if (!data.user) return <SignedOut data={data} />;
  if (updater.updateRequired) {
    return (
      <MobileNativeScreen>
        <main className="m-auto max-w-sm p-6 text-center">
          <h1 className="text-title font-semibold">Raven needs an update</h1>
          <p className="mt-2 text-small text-muted-foreground">
            {updater.updateRequired.message || "This version of Raven is too old for this server."}
          </p>
          {updater.state ? (
            <Button className="mt-4 w-full" onClick={() => void (updater.state?.available ? updater.download() : updater.checkNow())}>
              {updater.state.available ? `Download Raven ${updater.state.available.version}` : "Check for an update"}
            </Button>
          ) : null}
          {updater.error ? <p role="alert" className="mt-2 text-small text-muted-foreground">{updater.error}</p> : null}
          <Button className="mt-2 w-full" variant="secondary" onClick={() => void updater.checkCompatibility()}>Try again</Button>
          <Toaster />
        </main>
      </MobileNativeScreen>
    );
  }

  // Keyed by user so each signed-in user starts at Home.
  return <SignedInApp key={data.user.id} data={data} media={media} entry={entry} chat={chat} updater={updater} notice={notice} />;
}

type SignedInAppProps = Pick<ReturnType<typeof useMobileNativeApp>, "data" | "media" | "entry" | "chat"> & { updater: RavenUpdater; notice: ReactNode };

/** The signed-in layout and its Back stack. */
function SignedInApp({ data, media, entry, chat, updater, notice }: SignedInAppProps) {
  const { view, navigation } = useMobileNativeNavigation();
  // To everything shared with desktop, a list of its own is no particular place.
  const place: RavenView = view.kind === "messages" || view.kind === "places" ? HOME_VIEW : view;
  useLostRoom({ data, media, chat, view: place, onFallBack: (treeId) => navigation.navigate({ kind: "tree", id: treeId }) });
  useMessageNotifications(chat, data, place);
  useCallNotices(data, media);
  useOpenFromNotification(navigation.navigate);
  const talkingWhileMuted = useTalkingWhileMuted(
    media.audioState,
    media.phase === "connected" && media.audioSupported && !media.localMicEnabled && !media.localDeafened && !media.localServerMuted && !media.localListenOnly,
  );
  useEffect(() => {
    if (talkingWhileMuted) toast({ title: "You’re muted", description: "Nobody here can hear you." });
  }, [talkingWhileMuted]);

  // System Back closes what is open on top, then walks the in-app history while there is
  // somewhere to go back to. In a browser the history itself does (useBrowserHistory).
  const layerOpen = useLayerOpen();
  const ownBack = navigation.canGoBack || layerOpen;
  useEffect(() => {
    if (isWeb || !ownBack) return;
    const listener = onBackButtonPress(() => {
      if (!closeTopLayer()) navigation.goBack();
    });
    void listener.catch((error: unknown) => toast({ title: "System Back is unavailable", description: String(error), tone: "error" }));
    return () => {
      void listener.then((subscription) => subscription.unregister()).catch(() => undefined);
    };
  }, [ownBack, navigation.goBack]);

  // Looking at something else, you still have to hear of a vote in the call.
  const vote = media.callVote.vote;
  const voteElsewhere = vote?.outcome === "open" && !(view.kind === "nest" && view.id === vote.nestId);
  const voteHeadline = vote ? callVoteHeadline(vote, data.user?.id) : "";
  useEffect(() => {
    if (voteElsewhere) toast({ title: voteHeadline, description: "Open the call to see it." });
  }, [vote?.id, voteElsewhere]); // eslint-disable-line react-hooks/exhaustive-deps

  const serverName = data.serverProperties.name || "Raven";
  const inCall = media.activeNestId != null || entry.enteringNestId != null;
  const tab = isTab(view);
  // Over the list, which scrolls on beneath it. In a call it stands under the call's controls.
  const floating = tab && !inCall;
  return (
    <div className="ravenv1-scope raven-phone relative flex h-[var(--app-height,100dvh)] flex-col overflow-hidden bg-background pt-[env(safe-area-inset-top)] text-foreground">
      <header className="flex h-12 shrink-0 items-center gap-1 pl-2 pr-1.5">
        {tab ? (
          <span className="min-w-0 flex-1 truncate pl-2 text-body font-semibold">{serverName}</span>
        ) : (
          <div className="min-w-0 flex-1">
            <Button variant="ghost" className="h-10 gap-1 px-2" onClick={navigation.goBack}><ChevronLeft className="h-5 w-5" />Back</Button>
          </div>
        )}
        <button type="button" aria-label="Go to" onClick={() => focusGlobalSearch()} className="flex h-10 w-10 items-center justify-center rounded-control text-muted-foreground hover:bg-secondary hover:text-foreground">
          <Search className="h-5 w-5" />
        </button>
        <ReachingYouButton data={data} large onNavigate={navigation.navigate} />
        <YouMenu data={data} media={media} compact onNavigate={navigation.navigate} />
      </header>
      {tab ? notice : null}
      {tab && updater.state?.available ? (
        <div className="mx-1.5 mb-1.5 flex shrink-0 items-center gap-3 rounded-card bg-secondary/60 p-2 pl-3">
          <p className="min-w-0 flex-1 text-small">Raven {updater.state.available.version} is available.</p>
          <Button variant="secondary" className="shrink-0" onClick={() => navigation.navigate({ kind: "settings", section: "updates" })}>See what’s new</Button>
        </div>
      ) : null}
      <MediaErrorBanner media={media} />
      <main className={cn("min-h-0 flex-1", !floating && "px-1.5", !tab && !inCall && "pb-[max(0.375rem,env(safe-area-inset-bottom))]")}>
        <div className={cn("flex h-full min-w-0 flex-col overflow-hidden bg-card", floating ? "raven-under-tabs rounded-t-card" : "rounded-card")}>
          <ErrorBoundary name={`view ${view.kind}`} resetKey={view} fallback={(retry) => <RegionFallback onRetry={retry} />}>
            <PhoneView view={view} place={place} data={data} media={media} entry={entry} chat={chat} updater={updater} onNavigate={navigation.navigate} onBack={navigation.goBack} />
          </ErrorBoundary>
        </div>
      </main>
      {inCall ? <CallControls data={data} media={media} entry={entry} view={view} onNavigate={navigation.navigate} last={!tab} /> : null}
      {tab ? <Tabs view={view} data={data} chat={chat} floating={floating} onNavigate={navigation.navigate} /> : null}
      <SidebarGoTo data={data} media={media} entry={entry} chat={chat} view={place} onNavigate={navigation.navigate} />
      <RoomKnockToasts data={data} media={media} />
      <RoomSettingsHost data={data} media={media} chat={chat} view={place} onNavigate={navigation.navigate} />
      <ArrivalToasts data={data} media={media} className="top-[calc(env(safe-area-inset-top)+3.5rem)]" />
      <Toaster />
    </div>
  );
}

/** A notification was tapped while Raven was open, or opened it. */
function useOpenFromNotification(navigate: (view: MobileView) => void) {
  useEffect(() => subscribeOpenRequests(navigate), [navigate]);
}

/** The phone's own lists and settings menu, and every other view as desktop has it. */
function PhoneView({ view, place, data, media, entry, chat, updater, onNavigate, onBack }: Omit<SignedInAppProps, "notice"> & {
  view: MobileView;
  place: RavenView;
  onNavigate: (view: MobileView) => void;
  onBack: () => void;
}) {
  if (view.kind === "places" || view.kind === "messages") {
    return <SideList lens={view.kind === "places" ? "places" : "people"} data={data} media={media} entry={entry} chat={chat} onNavigate={onNavigate} />;
  }
  if (view.kind === "settings" && !view.section) {
    return (
      <div className="flex min-h-0 flex-1 flex-col pt-2">
        <UserSettingsNav
          section={undefined}
          canInvite={Boolean(capabilitiesOf(data.user).createInvites)}
          hasFiles={serverTakesFiles(data.serverProperties.properties)}
          labels={data.labels}
          onSelect={(section) => onNavigate({ kind: "settings", section })}
        />
      </div>
    );
  }
  const treeDetails = view.kind === "tree-settings" && !view.section ? data.getTreeDetails(view.id) : undefined;
  if (view.kind === "tree-settings" && treeDetails) {
    return (
      <div className="flex min-h-0 flex-1 flex-col pt-2">
        <TreeSettingsNav details={treeDetails} data={data} section={undefined} onSelect={(section) => onNavigate({ kind: "tree-settings", id: view.id, section })} />
      </div>
    );
  }
  return <MainView view={place} data={data} media={media} entry={entry} updater={updater} chat={chat} onNavigate={onNavigate} onBack={onBack} />;
}

/** One side of desktop's sidebar as a screen: spaces and their rooms, or people and conversations. */
function SideList({ lens, data, media, entry, chat, onNavigate }: Omit<SignedInAppProps, "notice" | "updater"> & { lens: "places" | "people"; onNavigate: (view: RavenView) => void }) {
  const state = useChatState(chat);
  const join = useRoomJoin({ data, media, entry, chat, view: HOME_VIEW, onNavigate });
  const people = useSidebarPeople(chat, state, data, HOME_VIEW);
  const [creating, setCreating] = useState(false);
  const space = data.labels.treeSingular.toLowerCase();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2">
      {lens === "places" ? (
        <SidebarSpaces data={data} media={media} chat={chat} state={state} view={HOME_VIEW} join={join} onNavigate={onNavigate} onNewSpace={() => setCreating(true)} />
      ) : (
        <SidebarPeople people={people} chat={chat} state={state} data={data} view={HOME_VIEW} join={join} onNavigate={onNavigate} />
      )}
      <NameDialog
        open={creating}
        onOpenChange={setCreating}
        title={`New ${space}`}
        description={`A ${space} is a private home for a group. You choose who joins.`}
        label="Name"
        placeholder="Weekend crew"
        submitLabel={`Create ${space}`}
        onSubmit={async (name) => {
          const tree = await data.createTree(name);
          setCreating(false);
          onNavigate({ kind: "tree", id: tree.id });
        }}
      />
    </div>
  );
}

/** The phone's main navigation: one capsule, and a marker that slides to the page you are on. */
function Tabs({ view, data, chat, floating, onNavigate }: { view: MobileView; data: RavenShellData; chat: SignedInAppProps["chat"]; floating: boolean; onNavigate: (view: MobileView) => void }) {
  const state = useChatState(chat);
  const conversations = state ? Object.values(state.conversations).map((conversation) => conversation.summary) : [];
  const waiting = peopleWaiting(data.pending, conversations);
  const newRooms = roomsWithNew(conversations, new Set(data.trees.map((tree) => tree.id)));
  const tabs: Array<{ kind: "home" | "places" | "messages" | "settings"; label: string; icon: LucideIcon; isNew?: string }> = [
    { kind: "home", label: "Home", icon: Home },
    { kind: "places", label: data.labels.treePlural, icon: LayoutGrid, isNew: newRooms > 0 ? "New messages in rooms" : undefined },
    { kind: "messages", label: "People", icon: Users, isNew: waiting.length > 0 ? "Waiting for you" : undefined },
    { kind: "settings", label: "Settings", icon: Settings },
  ];
  const at = tabs.findIndex((item) => item.kind === view.kind);
  return (
    <div
      className={cn(
        "flex shrink-0 justify-center px-4 pb-[max(0.625rem,calc(env(safe-area-inset-bottom)+0.25rem))]",
        floating ? "pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-card via-card/80 to-transparent pt-8" : "pt-1.5",
      )}
    >
      <nav
        className="pointer-events-auto relative grid h-[3.75rem] w-full max-w-sm grid-cols-4 rounded-full bg-popover/80 p-1 shadow-raised backdrop-blur-xl"
        aria-label="Main navigation"
      >
        <span
          aria-hidden
          className="absolute inset-y-1 left-1 w-[calc((100%-0.5rem)/4)] rounded-full bg-foreground/10 transition-transform duration-200 ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
          style={{ transform: `translateX(${at * 100}%)` }}
        />
        {tabs.map(({ kind, label, icon: Icon, isNew }) => {
          const here = view.kind === kind;
          return (
            <button
              key={kind}
              type="button"
              aria-current={here ? "page" : undefined}
              onClick={() => onNavigate({ kind })}
              className={cn(
                "relative flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-full text-caption font-medium transition-colors",
                here ? "text-foreground" : "text-muted-foreground active:text-foreground",
              )}
            >
              <span className="relative">
                <Icon className={cn("h-[1.375rem] w-[1.375rem] transition-[fill] duration-200", here ? "fill-foreground/20" : "fill-transparent")} strokeWidth={here ? 2 : 1.75} />
                {isNew ? <span className="absolute -right-1 -top-0.5 h-2.5 w-2.5 rounded-full border-2 border-popover bg-foreground" role="img" aria-label={isNew} /> : null}
              </span>
              <span className="max-w-full truncate px-1.5">{label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

/** A whole-screen state before the signed-in app: loading, sign-in, or a blocking problem. */
function MobileNativeScreen({ children }: { children: ReactNode }) {
  return (
    <div className="ravenv1-scope flex h-[var(--app-height,100dvh)] flex-col overflow-hidden bg-background pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-foreground">
      <header className="shrink-0 px-4 py-3 font-semibold">Raven</header>
      {children}
    </div>
  );
}

/** Nobody is signed in: a required password change, an unreachable server, or sign-in. */
function SignedOut({ data }: { data: RavenShellData }) {
  if (data.passwordChangeRequired) {
    return <MobileNativeScreen><ChoosePassword onChange={data.changePassword} onLogout={data.logout} /></MobileNativeScreen>;
  }
  if (data.serverUnreachable) {
    return (
      <MobileNativeScreen>
        <div className="m-auto max-w-sm p-6 text-center">
          <h1 className="text-title font-semibold">Can’t reach your server</h1>
          <p className="mt-2 break-all text-small text-muted-foreground">{data.apiServerUrl}</p>
          <Button className="mt-4" disabled={data.busy} onClick={() => void data.retryConnection()}>Try again</Button>
          <Button className="mt-2" variant="ghost" onClick={data.logout}>Sign out</Button>
        </div>
      </MobileNativeScreen>
    );
  }
  return (
    <MobileNativeScreen>
      <ShellLogin
        busy={data.busy}
        error={data.error}
        notice={data.notice}
        serverName={data.serverProperties.name}
        serverDescription={data.serverProperties.description}
        serverAvatar={data.serverProperties.avatar}
        apiServerUrl={data.apiServerUrl}
        apiServerHistory={data.apiServerHistory}
        onServerSelect={data.selectApiServer}
        accounts={accountsOffered(data.serverProperties)}
        onLogin={data.login}
        savedAccounts={data.savedAccounts}
        onSwitchAccount={data.switchAccount}
        onSignUp={data.signUp}
      />
      <Toaster />
    </MobileNativeScreen>
  );
}

/** A media failure, with a way to the OS permission page when that is the cause. */
function MediaErrorBanner({ media }: { media: RavenMediaAdapterState }) {
  if (!media.error) return null;
  // A browser keeps its permissions in its own settings, which no page can open.
  const canOpenPermissions = !isWeb && media.lastError?.kind === "permission_denied";
  const openPermissions = async () => {
    await media.leaveMediaSession();
    await mobileNativeCommands.openSettings();
  };
  return (
    <div role="alert" className="shrink-0 px-4 py-2 text-small text-muted-foreground">
      <p>{media.error}</p>
      {canOpenPermissions ? (
        <Button
          variant="ghost"
          className="mt-1"
          onClick={() => void openPermissions().catch((error: unknown) => toast({ title: "Could not open app permissions", description: String(error), tone: "error" }))}
        >
          {media.activeNestId ? "Leave call and open app permissions" : "Open app permissions"}
        </Button>
      ) : null}
    </div>
  );
}

/** Call controls stay on screen through every view while a call is active, and so does a join on its way. */
function CallControls({ data, media, entry, view, last, onNavigate }: {
  data: RavenShellData;
  media: RavenMediaAdapterState;
  entry: SignedInAppProps["entry"];
  view: MobileView;
  /** Nothing is below it, so it keeps clear of the phone's own bar. */
  last: boolean;
  onNavigate: (view: RavenView) => void;
}) {
  const [picking, setPicking] = useState(false);
  const showHand = useShowHand();
  const networkActivity = useNetworkActivity(media.activeNestId != null, media.networkActivity);
  const enteringId = entry.enteringNestId !== media.activeNestId ? entry.enteringNestId : null;
  const callName = media.activeNestId ? data.getNest(media.activeNestId)?.name ?? data.labels.nestSingular : "";
  const atCall = view.kind === "nest" && view.id === media.activeNestId;
  const entering = enteringId ? (
    <div className="flex justify-center px-3 pb-1 pt-1.5">
      <DockEntry
        name={data.getNest(enteringId)?.name ?? data.labels.nestSingular}
        pending={entry.pending?.nestId === enteringId ? entry.pending : null}
        onOpen={() => onNavigate({ kind: "nest", id: enteringId })}
        onCancel={entry.cancel}
      />
    </div>
  ) : null;
  const listenOnly = media.localListenOnly;
  const micOn = media.localMicEnabled && !media.localServerMuted && !listenOnly;
  const deafened = media.localDeafened || media.localServerDeafened;
  const cameraOn = media.localCameraEnabled;
  const micLabel = listenOnly ? LISTEN_ONLY_TITLE : media.localServerMuted ? "Muted by a moderator" : micOn ? "Mute microphone" : "Unmute microphone";
  const deafenLabel = media.localServerDeafened ? "Deafened by a moderator" : deafened ? "Undeafen" : "Deafen";
  const bottom = last ? "pb-[max(0.5rem,env(safe-area-inset-bottom))]" : "pb-1";
  if (!media.activeNestId) return <div className={cn("shrink-0", bottom)}>{entering}</div>;
  return (
    <footer className={cn("shrink-0 px-2 pt-1", bottom)} aria-label="Call controls">
      {entering}
      {entering ? null : (
        <div className="flex justify-center">
          <NetworkActivityIndicator compact activity={networkActivity} connected={media.phase === "connected" && !media.reconnecting} />
        </div>
      )}
      {atCall || entering ? null : (
        <button type="button" onClick={() => onNavigate({ kind: "nest", id: media.activeNestId! })} className="mb-1 flex h-9 w-full items-center justify-center gap-2 rounded-control px-3 hover:bg-secondary">
          {media.reconnecting || media.phase !== "connected" ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" aria-hidden /> : <LiveDot />}
          <bdi dir="auto" className="min-w-0 truncate text-small font-medium">{callName}</bdi>
          <span className="shrink-0 text-caption text-muted-foreground">
            {media.reconnecting ? "Reconnecting…" : media.phase === "joining" ? "Connecting…" : media.phase === "leaving" ? "Leaving…" : "Back to the call"}
          </span>
        </button>
      )}
      <div className="flex items-center justify-center gap-1.5 max-[359px]:gap-0.5">
        <div className="inline-flex items-center">
          <Button size="icon" className="h-11 w-10 rounded-r-none" variant="secondary" aria-label={micLabel} title={micLabel} disabled={listenOnly || media.localServerMuted || !media.audioSupported || media.busy} onClick={() => void media.toggleMic()}>
            {micOn ? <Mic /> : <MicOff className="text-destructive" />}
          </Button>
          <MenuChevron label="Microphone options" menu={<MicMenu media={media} />} />
        </div>
        <div className="inline-flex items-center">
          <Button size="icon" className="h-11 w-10 rounded-r-none" variant="secondary" aria-label={deafenLabel} title={deafenLabel} disabled={media.localServerDeafened || !media.deafenSupported || media.busy} onClick={() => void media.toggleDeafen()}>
            {deafened ? <HeadphoneOff className="text-destructive" /> : <Headphones />}
          </Button>
          <MenuChevron label="Output options" menu={<OutputMenu media={media} />} />
        </div>
        <div className="inline-flex items-center">
          <Button size="icon" className="h-11 w-10 rounded-r-none" variant={cameraOn ? "secondary" : "ghost"} aria-label={listenOnly ? LISTEN_ONLY_TITLE : cameraOn ? "Turn camera off" : "Turn camera on"} disabled={listenOnly || !media.cameraSupported || media.busy} onClick={() => void media.toggleCamera()}>
            {cameraOn ? <Video /> : <VideoOff />}
          </Button>
          <MenuChevron label="Camera options" menu={<CameraMenu media={media} />} />
        </div>
        {media.screenShareSupported && !listenOnly ? (
          <Button size="icon" className="h-11 w-10" variant={media.screenSharing ? "secondary" : "ghost"} aria-label={media.screenSharing ? "Stop sharing" : "Share your screen"} disabled={media.busy} onClick={() => (media.screenSharing ? void media.stopScreenShare().catch(() => undefined) : setPicking(true))}>
            <MonitorUp />
          </Button>
        ) : null}
        {showHand && media.handSupported ? (
          <Button size="icon" className="h-11 w-10" variant={media.localHand ? "secondary" : "ghost"} aria-label={media.localHand ? "Lower your hand" : "I’d like to speak"} aria-pressed={media.localHand} onClick={() => void media.setHand(!media.localHand).catch(() => undefined)}>
            <Hand />
          </Button>
        ) : null}
        <Button size="icon" className="h-11 w-10 max-[339px]:hidden" variant="ghost" aria-label="Mixer" title="Mixer" onClick={() => onNavigate({ kind: "mixer" })}>
          <SlidersHorizontal />
        </Button>
        <Button size="icon" className="h-11 w-10" variant="destructive" aria-label="Leave call" disabled={media.busy} onClick={() => void media.leaveMediaSession()}>
          <PhoneOff />
        </Button>
      </div>
      <ScreenSharePickerDialog
        open={picking}
        onOpenChange={setPicking}
        supportsDisplayAudio={Boolean(media.videoCapabilities?.supportsDisplayAudio)}
        supportsWindowAudio={Boolean(media.videoCapabilities?.supportsWindowAudio)}
        onPickDisplay={(display, withAudio, profile) => {
          setPicking(false);
          void media.startDisplayShare(display, withAudio, profile);
        }}
        onPickWindow={(target, withAudio, profile) => {
          setPicking(false);
          void media.startWindowShare(target, withAudio, profile);
        }}
      />
    </footer>
  );
}

/** A compact chevron attached to a call button that opens its device menu above it. */
function MenuChevron({ label, menu }: { label: string; menu: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="icon" variant="secondary" className="h-11 w-6 rounded-l-none border-l border-background/60" aria-label={label} title={label}>
          <ChevronUp className="h-3.5 w-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" className="w-[min(360px,calc(100vw-2rem))] p-2">{menu}</PopoverContent>
    </Popover>
  );
}
