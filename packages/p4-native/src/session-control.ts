// P4API calls block this worker only. The host can always publish cancellation,
// credits and prompt answers through shared memory while the call is in progress.
import type { CommandArg, MergeFiles, TaggedRecord } from "@rip4/p4";
import type { RequestFailure } from "./wire.ts";
export const Slot = {
  Cancel: 0,
  Credit: 1,
  Answer: 2,
} as const;
export type Slot = (typeof Slot)[keyof typeof Slot];
export const WINDOW = 2;
export const ANSWER_BYTES = 4096;
/**
 * What one command needs to reach its server. The environment (P4TICKETS,
 * P4TRUST, P4ENVIRO, P4CONFIG and the rest) is not part of it: it is the host
 * process environment, given once when the host is spawned.
 */
export interface HostSettings {
  port?: string;
  user?: string;
  client?: string;
  charset?: string;
  host?: string;
  cwd?: string;
  program?: string;
  programVersion?: string;
  /** The Windows code page of names, on a non-Unicode server. */
  codePage?: string;
  /** The Windows code page that P4API opens files in, unless a charset is set. */
  systemCodePage?: string;
}
export interface Task {
  command: string;
  args: CommandArg[];
  settings: HostSettings;
  input?: TaggedRecord;
  progress: boolean;
  control: SharedArrayBuffer;
  /** Open a new server connection first: the account logged out since the last one. */
  reconnect?: boolean;
}
export type WorkerEvent =
  | { type: "output"; bytes: Uint8Array }
  | { type: "prompt"; text: string; secret: boolean }
  | { type: "merge"; files: MergeFiles }
  /** ClientApi::Init started or returned (the host bounds the time between). */
  | { type: "connecting" }
  | { type: "connected" }
  | { type: "done"; error?: RequestFailure };
