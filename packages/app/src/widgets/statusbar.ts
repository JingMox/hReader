// This layer owns: the bottom statusbar (connection state / version / immersive entry / shortcut
// hints). It only writes text and events — no logic beyond judgments.

import type { Host } from "../dom.ts";
import type { ConnState, ReaderIntent, ReaderState } from "../state.ts";
import { APP_VERSION } from "../version.ts";
import { COPY } from "./copy.ts";
import type { Widget } from "./library.ts";

const CONN_TEXT: Readonly<Record<ConnState, string>> = {
  connecting: COPY.statusConnecting,
  live: COPY.statusLive,
  reconnecting: COPY.statusReconnecting,
  offline: COPY.statusOffline,
};

/** Absent `onIntent` = the immersive button is painted but not wired (a test stub); the wired path always gets a dispatch. */
export const mountStatusbar = (
  host: Host,
  parent: string,
  onIntent?: (intent: ReaderIntent) => void,
): Widget => {
  host.text(`${parent} #hr-version`, APP_VERSION);
  host.text(`${parent} #hr-shortcuts`, COPY.shortcuts);
  host.text(`${parent} #hr-meta-btn`, COPY.metaButton);
  host.attr(`${parent} #hr-meta-btn`, "title", COPY.metaButtonHint);
  host.on(`${parent} #hr-meta-btn`, "click", () => {
    onIntent?.({ kind: "metaOpened" });
  });
  host.text(`${parent} #hr-immersive-btn`, COPY.immersive);
  host.attr(`${parent} #hr-immersive-btn`, "title", COPY.immersiveHint);
  host.on(`${parent} #hr-immersive-btn`, "click", () => {
    onIntent?.({ kind: "immersiveToggled" });
  });
  // The fallback exit floating at the top hot-zone: a focused iframe swallows Esc/i — same intent as the statusbar button.
  host.text(`${parent} #hr-immersive-exit`, COPY.immersiveExit);
  host.on(`${parent} #hr-immersive-exit`, "click", () => {
    onIntent?.({ kind: "immersiveToggled" });
  });
  // The template ships all three buttons `disabled`: they may go live only from
  // this mount on — a click landing before the binding exists is silently
  // dropped. Stub shells (no `onIntent`) keep them inert, matching the unwired intent.
  if (onIntent !== undefined) {
    host.attr(`${parent} #hr-meta-btn`, "disabled", undefined);
    host.attr(`${parent} #hr-immersive-btn`, "disabled", undefined);
    host.attr(`${parent} #hr-immersive-exit`, "disabled", undefined);
  }

  let conn: ConnState | undefined = undefined;
  const update = (next: ReaderState): void => {
    if (next.conn !== conn) {
      host.text(`${parent} #hr-conn`, CONN_TEXT[next.conn]);
      host.attr(`${parent} #hr-conn`, "data-conn", next.conn);
      conn = next.conn;
    }
    host.attr(`${parent} #hr-statusbar`, "data-doc", next.docId);
  };

  return { update };
};
