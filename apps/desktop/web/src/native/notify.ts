import { registerCommands } from "./bus";
import { notifyHere } from "@/lib/push";

registerCommands({
  notifications_supported: () => "Notification" in window,
  notify_knock: ({ title, body }: { title: string; body: string }) => notifyHere(title, body),
  notify_message: ({ title, body }: { title: string; body: string }) => notifyHere(title, body),
});
