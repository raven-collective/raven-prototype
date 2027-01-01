import { isAndroid } from "@/mobileNative/platform";
import { isWeb } from "./platform";

/** What a notification is called here. */
export const NOTIFICATION_PLACE = isWeb || isAndroid ? "a notification" : "a Windows notification";
