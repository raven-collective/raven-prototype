import React from "react";
import ReactDOM from "react-dom/client";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { installCustomThemes } from "@/lib/customThemes";
import { installGlobalErrorLogging, logUiError } from "@/lib/diagnostics";
import { installSpeakingColor } from "@/lib/speakingColor";
import { installTheme } from "@/lib/theme";
import { requestOpen } from "@/mobileNative/openRequests";
import { AppCrashFallback } from "@/shells/ravenv1/RegionFallback";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@/styles.css";
import { WebApp } from "./WebApp";
import { installPage } from "./page";

installGlobalErrorLogging();
installSpeakingColor();
installTheme();
installCustomThemes();
installPage();

// Opened by tapping a notification.
const opened = new URLSearchParams(window.location.search).get("open");
if (opened) {
  requestOpen(opened);
  window.history.replaceState(null, "", window.location.pathname);
}

// Sessions stay in this browser's storage: it has no credential store for a page.
ReactDOM.createRoot(document.getElementById("root")!, {
    onUncaughtError: (error, info) => logUiError("uncaught render error", error, info.componentStack),
    onRecoverableError: (error, info) => logUiError("recoverable render error", error, info.componentStack),
  }).render(
    <React.StrictMode>
      <ErrorBoundary name="window" fallback={() => <AppCrashFallback />}>
        <WebApp />
      </ErrorBoundary>
    </React.StrictMode>,
  );
