import { useState } from "react";
import { Activity, ArrowDown, ArrowUp } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { fellBack, usePreferredTransport, useTransportReading } from "@/lib/callTransport";
import { focusPanelOnOpen } from "@/lib/focusHandoff";
import { cn } from "@/lib/utils";
import { InfoTooltip } from "./atoms";
import { CallTransportChoice } from "./CallTransport";
import { connectionNeedsAttention, connectionText, receivedScreenShareQualityNotice, screenShareQualityNotice } from "./networkActivity";
import type { MeasuredNetworkCategory, NetworkActivityCategory, NetworkActivitySnapshot, NetworkTransferRate } from "./networkActivity";
import { sendQualityTitle, type SendQuality, type SendQualityReading } from "./sendQuality";
/**
 * The network readout, and with it whether the call is on UDP or TCP. It is there when
 * someone switched it on, and by itself while the call is on TCP, which is worth knowing.
 */
export function NetworkActivityIndicator({
  activity,
  connected,
  compact = false,
  sendQuality,
  onOpenChange,
}: {
  activity: NetworkActivitySnapshot;
  /** The call is up, and not on its way back. */
  connected: boolean;
  /** On a phone's call bar. */
  compact?: boolean;
  sendQuality?: { quality: SendQuality; reading: SendQualityReading | null };
  onOpenChange?: (open: boolean) => void;
}) {
  const rateCategories = activity.categories.filter(
    (category): category is Exclude<NetworkActivityCategory, "connection" | "other"> => category !== "connection" && category !== "other",
  );
  const showRates = rateCategories.length > 0 && activity.directions.length > 0;
  const showConnection = activity.categories.includes("connection");
  const transport = useTransportReading(connected);
  const choice = usePreferredTransport();
  const [open, setOpen] = useState(false);
  const readout = activity.enabled && activity.active && (showRates || showConnection);
  const onTcp = transport?.transport === "tcp";
  // Outside a call there is nothing to measure, so there is nothing to show. An open panel
  // stays while the call moves, so switching does not take it away.
  if (!readout && !onTcp && !open) return null;

  const connectionLine = connectionText(activity.connection);
  const connectionWarning = connectionNeedsAttention(activity.connection);
  const summary = selectedNetworkSummary(activity);
  const summaryText = networkSummaryText(activity, summary);
  const ratesShown = readout && showRates;
  const label = ratesShown ? `Network activity: ${summaryText}` : "Network activity";
  const sendingShareQuality = screenShareQualityNotice(activity.screenShareQuality, activity.screenShareCaptureFps);
  const receivingShareQuality = receivedScreenShareQualityNotice(activity.screenShareQuality);
  const measuring = !activity.active || !summary || activity.updatedAt == null;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        onOpenChange?.(next);
      }}
    >
      <Tooltip label={onTcp ? "Connected over TCP" : "Network activity"}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={onTcp ? `Connected over TCP. ${label}` : label}
            className={cn(
              "h-9 shrink-0 items-center gap-2 rounded-control px-2 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground data-[state=open]:bg-secondary",
              // The dock has no room for the numbers in a narrow window; a phone's call bar has its own line.
              onTcp || open || compact ? "flex" : "hidden min-[1100px]:flex",
            )}
          >
            {/* Connection reads only in the popover, so with no rates the icon is what opens it. */}
            {onTcp ? <span className={cn("text-caption font-medium", fellBack(transport, choice) ? "text-warning" : "text-foreground")}>TCP</span> : null}
            {!ratesShown ? <Activity className="h-4 w-4" /> : measuring ? (
              <span className="text-caption">{summaryText}</span>
            ) : (
              <span className="rv-mono flex flex-col items-start text-caption leading-[14px] tabular-nums">
                {activity.directions.includes("incoming") ? <span className="flex items-center gap-1"><ArrowDown className="h-3 w-3" />{formatBitrate(summary.incoming)}</span> : null}
                {activity.directions.includes("outgoing") ? <span className="flex items-center gap-1"><ArrowUp className="h-3 w-3" />{formatBitrate(summary.outgoing)}</span> : null}
              </span>
            )}
          </button>
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent side="top" align={compact ? "center" : "end"} className="w-[340px] max-w-[calc(100vw-16px)] p-3.5" onOpenAutoFocus={focusPanelOnOpen}>
        <div className="flex items-center gap-1.5">
          <div className="text-small font-medium">Network activity</div>
          {ratesShown ? (
            <InfoTooltip label="About network activity" align="end">
              Media only. Total is what Raven measures for audio, video and screen sharing; sign-in, signalling and other system traffic are not included.
            </InfoTooltip>
          ) : null}
        </div>
        {readout && sendQuality?.reading ? (
          <p className={cn("mt-2 text-small", sendQuality.quality === "clear" ? "text-muted-foreground" : "text-warning")}>
            {sendQualityTitle(sendQuality.quality)}.
          </p>
        ) : null}
        <div className="mt-2 divide-y divide-border/70">
          {readout && showConnection ? (
            <div className="flex items-center justify-between gap-4 py-2">
              <span className="text-small">{NETWORK_CATEGORY_LABELS.connection}</span>
              <span className={cn("rv-mono text-caption tabular-nums", connectionWarning ? "text-warning" : "text-muted-foreground")}>{connectionLine}</span>
            </div>
          ) : null}
          {ratesShown ? rateCategories.map((category) => (
            <NetworkActivityRow key={category} category={category} activity={activity} />
          )) : null}
        </div>
        {readout && (sendingShareQuality || receivingShareQuality) ? (
          <div className="mt-3 rounded-control bg-warning/10 px-3 py-2 text-caption text-muted-foreground">
            <span className="font-medium text-warning">Screen share quality</span>
            {sendingShareQuality ? <p className="mt-0.5">{sendingShareQuality}</p> : null}
            {receivingShareQuality ? <p className="mt-0.5">{receivingShareQuality}</p> : null}
          </div>
        ) : null}
        <div className={cn("mt-2", readout && "border-t border-border/70 pt-3")}>
          <CallTransportChoice reading={transport} connected={connected} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

function NetworkActivityRow({
  category,
  activity,
}: {
  category: Exclude<NetworkActivityCategory, "connection">;
  activity: NetworkActivitySnapshot;
}) {
  const label = NETWORK_CATEGORY_LABELS[category];
  const rate = activity.rates[category];
  return (
    <div className="flex items-center justify-between gap-4 py-2">
      <span className={cn("text-small", category === "total" && "font-medium")}>{label}</span>
      <span className="rv-mono flex items-center gap-3 text-caption tabular-nums text-muted-foreground">
        {activity.directions.includes("incoming") ? <span className="flex items-center gap-1"><ArrowDown className="h-3 w-3" />{formatBitrate(rate.incoming)}</span> : null}
        {activity.directions.includes("outgoing") ? <span className="flex items-center gap-1"><ArrowUp className="h-3 w-3" />{formatBitrate(rate.outgoing)}</span> : null}
      </span>
    </div>
  );
}

const NETWORK_CATEGORY_LABELS: Record<NetworkActivityCategory, string> = {
  audio: "Audio",
  video: "Video",
  screenShare: "Screen share",
  other: "Other",
  total: "Total",
  connection: "Connection",
};

function selectedNetworkSummary(activity: NetworkActivitySnapshot): NetworkTransferRate | null {
  const measurable = activity.categories.filter(
    (category): category is MeasuredNetworkCategory => category !== "total" && category !== "other" && category !== "connection",
  );
  if (activity.categories.includes("total")) return activity.rates.total;
  if (measurable.length === 0) return null;
  return measurable.reduce<NetworkTransferRate>(
    (sum, category) => ({
      incoming: sum.incoming + activity.rates[category].incoming,
      outgoing: sum.outgoing + activity.rates[category].outgoing,
    }),
    { incoming: 0, outgoing: 0 },
  );
}

function networkSummaryText(activity: NetworkActivitySnapshot, rate: NetworkTransferRate | null) {
  if (!activity.active) return "No media";
  if (!rate) return "Not measured";
  if (activity.updatedAt == null) return "Measuring…";
  return [
    activity.directions.includes("incoming") ? `down ${formatBitrate(rate.incoming)}` : null,
    activity.directions.includes("outgoing") ? `up ${formatBitrate(rate.outgoing)}` : null,
  ].filter(Boolean).join(", ");
}

function formatBitrate(bitsPerSecond: number) {
  if (bitsPerSecond >= 1_000_000) {
    const value = bitsPerSecond / 1_000_000;
    return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} Mbit/s`;
  }
  const value = bitsPerSecond / 1_000;
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} Kbit/s`;
}
