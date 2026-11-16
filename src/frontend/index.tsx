import { Smartphone } from "lucide-react";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import { createScrcpyTab } from "./ScrcpyTab.js";

const TAB_ID = "scrcpy";

export function activate(app: TermixApp): void {
  app.registerRailItem({
    id: TAB_ID,
    icon: Smartphone,
    titleKey: "tab.title",
    kind: "tab",
    permission: "use",
  });
  app.registerTab(TAB_ID, createScrcpyTab(app), {
    icon: Smartphone,
    titleKey: "tab.title",
    singleton: true,
    hostless: true,
  });
}
