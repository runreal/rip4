/** The decisions only the user makes, as the server asks for them (see `server/platform.ts`). */

/** One row of a write preview, as the tools shape it. */
export interface ConsentRow {
  label: string;
  detail?: string;
}

export type Consent =
  | { kind: "remove"; name: string }
  | { kind: "local-root"; port: string; client: string; root: string }
  | { kind: "trust"; port: string; fingerprint: string }
  | {
      kind: "write";
      title: string;
      notice: string;
      rows: readonly ConsentRow[];
      count: number;
    }
  | { kind: "merge"; result: string }
  | { kind: "swarm"; message: string; detail: string; accept: string };

export type ConsentKind = Consent["kind"];

/** A message the user acknowledges; it decides nothing. */
export interface Notice {
  title: string;
  message: string;
  detail: string;
}

/** The two things the server lets the user pick a local path for. */
export type PathPick = "workspace-root" | "swarm-ca";

/** How a consent reads: what is asked, the detail, and the label of the accepting button. */
export interface ConsentText {
  title: string;
  message: string;
  detail: string;
  accept: string;
}
