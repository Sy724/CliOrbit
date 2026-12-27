import React from "react";
import ReactDOM from "react-dom/client";
import { loadSettings, resolveEffectiveTheme } from "./settings";
import { isMac, isWindows } from "./utils/platform";
import "./index.css";

const isTrayPopover =
  new URLSearchParams(window.location.search).get("view") === "tray";

const RootView = isTrayPopover
  ? React.lazy(() =>
      import("./components/TrayPopover").then((m) => ({
        default: m.TrayPopover,
      }))
    )
  : React.lazy(() => import("./App"));

document.documentElement.setAttribute(
  "data-platform",
  isWindows ? "windows" : isMac ? "macos" : "other"
);
document.documentElement.setAttribute(
  "data-theme",
  resolveEffectiveTheme(loadSettings().theme)
);

if (isMac) {
  document.documentElement.setAttribute("data-native-glass", "true");
  document.documentElement.style.background = "transparent";
  document.body.classList.remove("bg-zinc-950");
  document.body.style.background = "transparent";
}

if (isTrayPopover) {
  document.documentElement.setAttribute("data-view", "tray");
  document.documentElement.style.background = "transparent";
  document.body.classList.remove("bg-zinc-950", "text-zinc-100");
  document.body.style.background = "transparent";
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <React.Suspense fallback={null}>
      <RootView />
    </React.Suspense>
  </React.StrictMode>
);
