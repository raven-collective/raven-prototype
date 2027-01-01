import { useState } from "react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { chooseTransport, fellBack, transportExplanation, usePreferredTransport, type CallTransport, type TransportReading } from "@/lib/callTransport";
import { SegmentedChoice } from "./atoms";

export const TRANSPORTS: readonly { id: CallTransport; label: string }[] = [
  { id: "udp", label: "UDP" },
  { id: "tcp", label: "TCP" },
];

/** Says whether the call is on UDP or TCP, and lets you move it. Part of the network readout. */
export function CallTransportChoice({ reading, connected }: { reading: TransportReading | null; connected: boolean }) {
  const choice = usePreferredTransport();
  const [moving, setMoving] = useState(false);
  const choose = async (transport: CallTransport) => {
    setMoving(true);
    try {
      await chooseTransport(transport, connected);
    } catch {
      toast({ title: `Couldn’t move the call to ${transport.toUpperCase()}`, description: "The call goes on as it was. Your choice applies to the next one." });
    } finally {
      setMoving(false);
    }
  };
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <div className="text-small font-medium">{reading ? `Connected over ${reading.transport.toUpperCase()}` : "Checking the connection"}</div>
        <SegmentedChoice label="How calls travel" options={TRANSPORTS} selected={choice} disabled={moving || !connected} onSelect={(transport) => void choose(transport)} />
      </div>
      <p className="mt-2 text-small text-muted-foreground">{transportExplanation(reading, choice)}</p>
      {fellBack(reading, choice) ? (
        <Button variant="secondary" size="sm" className="mt-3" disabled={moving || !connected} onClick={() => void choose("udp")}>Try UDP again</Button>
      ) : null}
      <p className="mt-2 text-caption text-subtle">Changing it reconnects the call, so sound stops for a moment. Your choice is kept on this device.</p>
    </div>
  );
}
