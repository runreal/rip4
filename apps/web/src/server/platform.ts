/**
 * What the server side asks of the platform it runs on (slice 17, D31).
 *
 * Every decision that only the user may make (trusting a server, allowing a
 * local read, applying a write) is a typed `Consent`. The wording lives here,
 * so every front end that asks (today the web page's consent dialogs) says
 * the same thing.
 */
import type { Consent, ConsentText } from "../shared/consent.ts";

export type {
  Consent,
  ConsentKind,
  ConsentRow,
  ConsentText,
  Notice,
  PathPick,
} from "../shared/consent.ts";
import type { Notice, PathPick } from "../shared/consent.ts";

/** The text for a consent. Inputs are bounded here, so no caller can make a dialog unreadable. */
export function describe(consent: Consent): ConsentText {
  switch (consent.kind) {
    case "remove":
      return {
        title: "Remove connection",
        message: `Remove the saved connection ${consent.name.slice(0, 128)}?`,
        detail: "Only the saved connection is removed; Perforce tickets and trust stay.",
        accept: "Remove connection",
      };
    case "local-root":
      return {
        title: "Local workspace review",
        message: "Allow local file preview for this workspace in this window?",
        detail: `${consent.port} • ${consent.client}\n${consent.root}`,
        accept: "Allow preview",
      };
    case "trust":
      return {
        title: "Verify server fingerprint",
        message: `Trust the TLS fingerprint of ${consent.port.slice(0, 256)}?`,
        detail:
          `${consent.fingerprint.slice(0, 256)}\n\n` +
          "Compare it with the fingerprint your Perforce administrator published. " +
          "Trusting it records it in your P4TRUST file.",
        accept: "Trust fingerprint",
      };
    case "write": {
      const more = consent.count - consent.rows.length;
      return {
        title: "Confirm Perforce operation",
        message: consent.title,
        detail:
          `${consent.notice.slice(0, 1600)}\n\n${consent.count} preview items:\n` +
          consent.rows
            .map((row) => [row.label, row.detail].filter(Boolean).join(" · "))
            .join("\n") +
          (more > 0
            ? `\n\n…and ${more} more of ${consent.count}. The full list is in the preview in the window.`
            : ""),
        accept: "Apply reviewed operation",
      };
    }
    case "merge":
      return {
        title: "Accept external merge result?",
        message: "Accept the result from your configured merge tool?",
        detail: consent.result.slice(0, 1100),
        accept: "Accept merge",
      };
    case "swarm":
      return {
        title: "Confirm Swarm request",
        message: consent.message,
        detail: consent.detail,
        accept: consent.accept,
      };
  }
}

/** What one window (one browser tab, later) can ask of its platform. */
export interface WindowPlatform {
  /** False once the window is gone; nothing may be asked of it then. */
  alive(): boolean;
  /** True when the user accepted. Declining, closing or aborting is false. */
  consent(request: Consent, signal?: AbortSignal): Promise<boolean>;
  inform(notice: Notice): Promise<void>;
  /** A local path the user picked, or undefined. Server code turns it into a handle. */
  pickPath(kind: PathPick): Promise<string | undefined>;
  /** Opens a checked local file in the user's editor. */
  openInEditor(path: string, line: number): Promise<void>;
  /** Shows a checked local file in the system file manager. */
  reveal(path: string): Promise<void>;
  /** Hands a checked https URL to the system browser. */
  openExternal(url: string): Promise<void>;
  copy(text: string): void;
  /** A notification for long work that finished while the user looked elsewhere. */
  notify(title: string, body: string): void;
}

/** What the process as a whole asks of its platform: start-up failures and quitting. */
export interface AppPlatform {
  inform(notice: Notice): Promise<void>;
  /** A start-up failure the user must see before the process exits. */
  fatal(title: string, message: string): void;
  /** Perforce work is still running at quit; "quit" abandons it. */
  quitWhileRunning(labels: readonly string[], signal: AbortSignal): Promise<"quit" | "wait">;
}
