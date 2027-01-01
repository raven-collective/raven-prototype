import { useEffect, useState } from "react";
import { toast } from "@/components/ui/toast";
import { Switch } from "@/components/ui/switch";
import { NOTIFICATION_PLACE } from "@/lib/notificationPlatform";
import { loadNotificationSettings, notificationCommands, saveNotificationSettings, type NotificationSettings } from "@/lib/notifications";
import { isAppleMobile, isWeb } from "@/lib/platform";
import { isAndroid } from "@/mobileNative/platform";
import { setStaysReachable, staysReachable } from "@/mobileNative/reachable";
import { pushAvailability, pushIsOn, syncPush, turnOffPush, turnOnPush } from "@/lib/push";
import { SettingsHint, SettingsRow, SettingsRows, SettingsToggleRow } from "@/shells/ravenv1/SettingsScaffold";

type Properties = Record<string, unknown> | undefined;

export function NotificationSettingsPanel({ properties }: { properties?: Properties }) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [settings, setSettings] = useState<NotificationSettings>(() => loadNotificationSettings());

  useEffect(() => {
    let active = true;
    notificationCommands
      .supported()
      .then((next) => {
        if (active) setSupported(next);
      })
      .catch(() => {
        if (active) setSupported(false);
      });
    return () => {
      active = false;
    };
  }, []);

  if (supported === null) return null;
  if (!supported && !isWeb) return <SettingsHint>Notifications don’t work on this system yet.</SettingsHint>;

  const set = (patch: Partial<NotificationSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveNotificationSettings(next);
    void syncPush(properties).catch(() => toast({ title: "Your server didn’t get this change", description: "It applies the next time Raven connects.", tone: "error" }));
  };

  return (
    <div className="space-y-3">
      {isWeb ? <PushRow properties={properties} /> : null}
      {isAndroid ? <StayReachableRow /> : null}
      <SettingsRows>
        <SettingsToggleRow
          label="Knocks"
          description={`Show ${NOTIFICATION_PLACE} when someone knocks on you while Raven is in the background. Do not disturb silences it.`}
          checked={settings.knocks}
          onChange={(knocks) => set({ knocks })}
        />
        <SettingsToggleRow
          label="New messages"
          description={`Show ${NOTIFICATION_PLACE} for new messages while Raven is in the background. Muted conversations and Do not disturb stay quiet.`}
          checked={settings.messages}
          onChange={(messages) => set({ messages })}
        />
        <SettingsToggleRow
          label="Show message text"
          description="Include the start of the message. Off shows only who it’s from."
          checked={settings.messageText}
          disabled={!settings.messages}
          onChange={(messageText) => set({ messageText })}
        />
        <SettingsToggleRow
          label="Events"
          description="Invitations to events and a reminder 10 minutes before they start."
          checked={settings.events}
          onChange={(events) => set({ events })}
        />
      </SettingsRows>
    </div>
  );
}

const PUSH_BLOCKED = {
  needsInstall: "On iPhone and iPad this works once Raven is on your home screen. In Safari tap Share, then Add to Home Screen, and open Raven from there.",
  notOffered: "This server doesn’t send notifications. You get them only while Raven is open.",
  unsupported: "This browser can’t receive them. You get notifications only while Raven is open.",
  blocked: "Notifications are blocked for Raven. Allow them in your phone’s or browser’s settings, then open Raven again.",
} as const;

/** Android: no push service, so Raven stays connected itself. Off until someone turns it on here. */
function StayReachableRow() {
  const [on, setOn] = useState(staysReachable);
  const change = (next: boolean) => {
    setOn(next);
    setStaysReachable(next).catch(() => {
      setOn(!next);
      toast({ title: "Raven can’t stay connected", description: "Android refused it. Allow notifications and background use for Raven in your phone’s settings.", tone: "error" });
    });
  };
  return (
    <>
      <SettingsRows>
        <SettingsToggleRow
          label="Stay reachable"
          description="Keep Raven connected while it’s in the background, so knocks and messages arrive."
          checked={on}
          onChange={change}
        />
      </SettingsRows>
      <SettingsHint>Android shows a small “Raven is connected” notification while this is on. It uses some battery, and nothing passes through Google. Swiping Raven away from recent apps disconnects it until you open it again.</SettingsHint>
    </>
  );
}

/** Whether this device is told of things while Raven is closed. Off until someone turns it on here. */
function PushRow({ properties }: { properties: Properties }) {
  const [on, setOn] = useState(pushIsOn);
  const [busy, setBusy] = useState(false);
  const availability = pushAvailability(properties);
  const carrier = isAppleMobile ? "Apple" : "your browser’s maker (Google, Apple, Mozilla or Microsoft)";
  const change = async (next: boolean) => {
    setBusy(true);
    try {
      await (next ? turnOnPush(properties) : turnOffPush());
      setOn(next);
    } catch (error) {
      toast({ title: "Notifications are still off", description: error instanceof Error ? error.message : undefined, tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <SettingsRows>
        <SettingsRow
          label="Notify me when Raven is closed"
          description={availability === "ready" ? "Knocks, messages and events reach this device even when Raven isn’t open." : PUSH_BLOCKED[availability]}
          control={<Switch checked={on && availability === "ready"} disabled={busy || availability !== "ready"} onCheckedChange={(next) => void change(next)} aria-label="Notify me when Raven is closed" />}
        />
      </SettingsRows>
      {availability === "ready" ? (
        <SettingsHint>Your server sends these through {carrier}. They are encrypted for this device, so {isAppleMobile ? "Apple" : "that company"} can’t read them or see who they are from. It does see that your server sent this device something, and when.</SettingsHint>
      ) : null}
    </>
  );
}
