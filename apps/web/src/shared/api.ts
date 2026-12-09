import type { SwarmStatus, SwarmReply, SwarmComment } from "./swarm.ts";
import type { ErrorCode, NoteView, NoteWrite } from "@rip4/core";
import type { ConsentKind, ConsentText, Notice, PathPick } from "./consent.ts";
export type { ConsentKind, ConsentText, Notice, PathPick };
export const PAGE = 64;
/** The most rows one `list` reply carries; a longer list says how many matched. */
export const LIST_LIMIT = 5000;
export const CHUNK = 32_768;
export const PATCH_LIMIT = 512 * 1024;
export type Section = "profiles" | "workspaces" | "changes" | "files";
export interface Row {
  id: string;
  label: string;
  detail?: string;
  /** Connections: the row's sign-in status ("logged-in", "signed-out", "not checked", …). */
  status?: string;
  /** The open connection, the open workspace or the selected change. */
  current?: boolean;
  /** Connections: found in the environment or P4CONFIG; it cannot be edited or removed. */
  discovered?: boolean;
  /** Review files (the `files` section): marks, counts, labels and the loaded diff. */
  review?: ReviewRow;
}
/** What a review file row adds to its label (path) and detail (action). */
export interface ReviewRow {
  /** Marked reviewed in core's shared store, which the terminal UI reads too. */
  reviewed: boolean;
  /** Counted or loaded lines; absent until core has counted the file. */
  additions?: number;
  deletions?: number;
  /** The revision labels, such as `#3 → workspace`. */
  labels: string;
  /** The depot path the file was moved from. */
  movedFrom?: string;
  /**
   * The file's loaded diff: a handle that changes whenever the diff does (other
   * options, a reload) and expires with the review, and the patch length to
   * fetch in `CHUNK`s with `review-patch`. Absent until core has loaded it.
   */
  patch?: { id: string; length: number };
  /** Why a loaded file shows no text (binary, no change, over the preview limit). */
  summary?: string;
}
/** The open review as the window shows it; `id` changes with each review. */
export interface ReviewInfo {
  id: string;
  /** Lines of context around each hunk, or the whole file. */
  context: number | "file";
  ignore: boolean;
  /** A comparison of two depot revisions rather than a change. */
  revisions: boolean;
}
export interface RowList {
  rows: Row[];
  /** Rows that matched; more than `rows.length` when the list was cut at `LIST_LIMIT`. */
  total: number;
}
/**
 * A server prompt answered in the window (password, OTP, other text). A TLS
 * fingerprint is approved in a native main-process dialog instead, so the
 * renderer can never trust a server on its own.
 */
export interface Prompt {
  id: string;
  kind: "secret" | "text";
  text: string;
}
export interface ProfileFields {
  name: string;
  port: string;
  user: string;
  client?: string;
  charset?: string;
}
/** The window's theme: the system's until the user toggles it (shared by every window). */
export type ThemeChoice = "system" | "light" | "dark";
export interface State {
  version: number;
  toolRevision: number;
  toolNotice: string;
  /** A session is open and signed in, so the workbench can be shown. */
  connected: boolean;
  /** The open session's sign-in: none open, signed in, or open but signed out. */
  session: "none" | "signed-in" | "signed-out";
  busy: boolean;
  user: string;
  /** How the window talks to Perforce ("native", "cli"). */
  transport: string;
  workspace: string;
  error: string;
  /** `error`'s typed code and its hint; empty when there is no error. */
  errorCode: ErrorCode | "";
  errorHint: string;
  warning: string;
  /** The review pane shows older data while a refresh runs. */
  stale: boolean;
  /** What the review pane shows, also when it is not a row of the change list. */
  heading: string;
  theme: ThemeChoice;
  /** Damaged local files that were set aside, as labels without their paths. */
  notices: string[];
  prompt?: Prompt;
  counts: Record<Section, number>;
  swarm?: SwarmStatus;
  swarmInline?: readonly SwarmComment[];
  notes?: string;
  selectedFile?: string;
  diff?: { id: string; name: string; summary: string; length: number };
  review?: ReviewInfo;
  /** `id` stays the same for an operation's whole life, across progress ticks. */
  activities: {
    id: string;
    label: string;
    phase: string;
    cancellable: boolean;
    progress?: string;
  }[];
}
export interface Requests {
  state: [];
  list: [section: Section, filter: string];
  save: [fields: ProfileFields];
  /** A saved connection's fields, for its edit form. */
  profile: [id: string];
  edit: [id: string, fields: ProfileFields];
  /** Removes a saved connection after a native confirmation. */
  remove: [id: string];
  logout: [];
  /** Sign the open session in again; `true` asks for every factor (multi-factor). */
  signIn: [mfa: boolean];
  /** The command catalogue as the window shows it: titles and keys after `keys.json`. */
  commands: [];
  /** Runs one of `MAIN_COMMANDS`; nothing else is accepted. */
  command: [id: MainCommand];
  /** Damaged-file notices: dismiss them, or show where the files are in a native dialog. */
  storage: [action: "dismiss" | "details"];
  connect: [id: string];
  disconnect: [];
  workspace: [id: string];
  change: [id: string];
  file: [id: string];
  chunk: [id: string, index: number];
  answer: [id: string, answer: string];
  cancel: [id: string];
  refresh: [];
  /** Answers a consent request the server pushed; `true` accepts. */
  consent: [id: string, accept: boolean];
  /** Lists a folder in a path pick; "" starts at the home folder. Returns handles, never takes paths. */
  browse: [pick: string, folder: string];
  /** Ends a path pick with an entry handle from `browse`; "" cancels. */
  pick: [pick: string, entry: string];
  /** Stores the theme the page toggled to (the page knows the system appearance). */
  theme: [choice: "light" | "dark"];
  /** Stops the server. Without `force`, running Perforce work is returned instead. */
  quit: [force: boolean];
  notes: [review: string, action: NoteRequest];
  swarm: [action: string, data: Record<string, unknown>];
  tool: [action: ToolAction, input: ToolInput<ToolAction>];
}
export interface Replies {
  state: State;
  list: RowList;
  save: void;
  profile: ProfileFields;
  edit: void;
  remove: void;
  logout: void;
  signIn: void;
  commands: CommandList;
  command: void;
  storage: void;
  connect: void;
  disconnect: void;
  workspace: void;
  change: void;
  file: void;
  chunk: string;
  answer: void;
  cancel: void;
  refresh: void;
  consent: void;
  browse: Listing;
  pick: void;
  theme: void;
  /** Labels of Perforce work that is still running; empty when the server is stopping. */
  quit: { running: string[] };
  notes: NoteReply;
  /** `ca`: the handle of a private CA chosen in a native dialog (`choose-ca`); never its path. */
  swarm: SwarmReply & { ca?: string };
  tool: ToolOutput<ToolAction>;
}
/** An error as it crosses the bridge: the typed code from core with its text and hint. */
export interface BridgeError {
  code: ErrorCode;
  message: string;
  hint: string;
}
/** Every reply from main; a refused or failed request is a value, not a bare string. */
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: BridgeError };
export type Call = <K extends keyof Requests>(
  op: K,
  ...args: Requests[K]
) => Promise<Outcome<Replies[K]>>;
export interface Bridge {
  call: Call;
  subscribe(listener: () => void): () => void;
}

/** One folder in a path pick. Entries are handles; `path` is shown, never sent back. */
export interface Listing {
  path: string;
  /** This folder, to choose it (a workspace root) or to go back to. */
  here: string;
  parent?: string;
  entries: { id: string; name: string; folder: boolean }[];
  /** More entries than are listed. */
  truncated: boolean;
}

/** What the server pushes to a tab over its socket. */
export type Push =
  | { type: "hello"; tab: string }
  | { type: "changed" }
  | { type: "consent"; id: string; kind: ConsentKind; text: ConsentText }
  /** The consent was withdrawn (its operation was cancelled); close it unanswered. */
  | { type: "consent-closed"; id: string }
  | { type: "notice"; notice: Notice }
  | { type: "pick"; id: string; kind: PathPick }
  | { type: "pick-closed"; id: string }
  | { type: "open"; url: string }
  | { type: "copy"; text: string }
  | { type: "notify"; title: string; body: string }
  | { type: "stopped" };

/** A page of rows from a list a tool shows; `offset` is where the page starts. */
export interface RowPage {
  rows: Row[];
  offset: number;
  total: number;
}
/** A preview made in main and held there; the renderer only names it by `id`. */
export interface PlanSummary {
  id: string;
  title: string;
  notice: string;
  count: number;
}
export interface PlanReply {
  plan: PlanSummary;
}
export interface WorkspaceFields {
  name: string;
  root: string;
  view: string;
  description: string;
  stream: string;
  /** The workspace form's Options and LineEnd, as Perforce spells them. */
  options?: string;
  lineEnd?: string;
}
/** Canonical PNG data URIs re-encoded in main. */
export interface ImagePair {
  before?: string;
  after?: string;
}
type Paged = { offset?: number };
/** A page of a submit inventory and its selection (see `submit-inventory`). */
export interface SubmitFiles extends RowPage {
  inventory: string;
  /**
   * Names the changelist for a later `submit-inventory` or `resolve`. Unlike
   * row handles it survives the refresh after a write; it grants no write.
   */
  target: string;
  /** Rows of this page that are selected. */
  checked: string[];
  selected: number;
  /** The changelist as shown ("12", "default"). */
  change: string;
  shelf: boolean;
  /** The change's saved description, to prefill the form (empty for a shelf or default). */
  description: string;
}
/** A submit's outcome as the result view shows it; the rows are the report's. */
export interface SubmitResult {
  state: "submitted" | "pending" | "restored" | "unknown";
  headline: string;
  advice?: string;
  issue: string;
  /** For a change left pending: the target for retry, resolves and sync (see `submitNextSteps`). */
  target?: string;
  retry: boolean;
  resolve: boolean;
  sync: boolean;
}
/** A page of pending resolves with what the resolve form needs. */
export interface ResolvePage extends RowPage {
  /** Names this resolve preview, for "all when none selected". */
  preview: string;
  /** Names the changelist again after a write (see `SubmitFiles.target`). */
  target: string;
  change: string;
  /** Resolve records that do not map to verified workspace files. */
  unmapped: number;
  /** The transport can run an external merge tool. */
  manual: boolean;
}
/** The three-way view of a manual merge, each side a whole-file patch fetched in chunks. */
export interface MergeView {
  id: string;
  path: string;
  sides: { label: string; title: string; length: number; summary?: string }[];
}
type None = Record<string, never>;
export type ChangeScope = "workspace" | "mine" | "shared";
export type SyncMode = "normal" | "force" | "metadata";
export type ChangeAction =
  | "create"
  | "edit"
  | "delete"
  | "move"
  | "shelve"
  | "unshelve"
  | "delete-shelf"
  | "revert"
  | "revert-unchanged"
  | "lock"
  | "unlock"
  | "type";
export type FileAction = "add" | "edit" | "delete" | "move" | "revert" | "lock" | "unlock";
export type ResolveChoice = "safe" | "merge" | "yours" | "theirs" | "manual";
export type UnchangedChoice = "submit" | "revert" | "leave";
export type IntegrationAction = "editor" | "reveal";

/**
 * Every desktop tool request: its input as the renderer sends it and the reply
 * main returns. Strings named for rows (`change`, `file`, `folder`, `target`,
 * `files`, `id`) are opaque handles main issued; main validates every input
 * against this map before it reaches core.
 */
export interface ToolRequests {
  "workspace-info": {
    input: None;
    /**
     * `altRoots` are handles for the form's current alternate roots (kept or
     * dropped, never retyped); `header` is the behind-head estimate with its
     * age, the root and the stream or view size.
     */
    reply: { fields: WorkspaceFields; altRoots?: Row[]; header?: string };
  };
  "workspace-folder": { input: None; reply: { folder?: Row } };
  streams: { input: Paged; reply: RowPage };
  "workspace-plan": {
    input: {
      action: "create" | "edit" | "delete";
      name?: string;
      root?: string;
      view?: string;
      description?: string;
      stream?: string;
      /** Create from this template workspace (`client -t`). */
      template?: string;
      options?: string;
      lineEnd?: string;
      /** Folder handles from the native picker or `workspace-info`; replaces the list. */
      altRoots?: string[];
    };
    reply: PlanReply;
  };
  "sync-plan": {
    /** `revision` is a submitted changelist number as typed; blank syncs to head. */
    input: { mode: SyncMode; file?: string; revision?: string };
    reply: PlanReply;
  };
  changes: {
    /** `filter` (shelves only): a user and/or a `//depot/path`; `max` asks for more shelves. */
    input: { scope: ChangeScope; filter?: string; max?: number } & Paged;
    /** `more`: the server returned a full page of shelves, so more may exist past `max`. */
    reply: RowPage & { more?: boolean; max?: number };
  };
  opened: { input: { change: string; shelf?: boolean } & Paged; reply: RowPage };
  "change-plan": {
    input: {
      action: ChangeAction;
      change?: string;
      target?: string;
      files?: string[];
      description?: string;
      all?: boolean;
      /** Several changelists, each as a whole, in one plan (instead of `change` and `files`). */
      changes?: string[];
      /** The new Perforce file type for `type`. */
      type?: string;
    };
    reply: PlanReply;
  };
  browse: {
    input: { view: "depot" | "workspace"; folder?: string; filter?: string } & Paged;
    /** `here`: a handle for the listed folder itself (a move destination in the workspace tree). */
    reply: RowPage & { here?: string };
  };
  "file-plan": {
    /** `folder`: move into this browsed workspace folder (else beside the file), named `name`. */
    input: {
      action: FileAction;
      file: string;
      target?: string;
      name?: string;
      type?: string;
      folder?: string;
    };
    reply: PlanReply;
  };
  scan: {
    /** `only`: add, edit or delete on a folder, a reconcile of it shown filtered to that action. */
    input: { mode: "reconcile" | "clean"; folder?: string; only?: "add" | "edit" | "delete" };
    reply: { total: number; notice: string };
  };
  candidates: { input: Paged; reply: RowPage };
  /** `all`: every listed candidate of the scan, past one page. */
  "scan-plan": { input: { files: string[]; target?: string; all?: boolean }; reply: PlanReply };
  "submit-plan": {
    /**
     * `inventory` (from `submit-inventory`) submits its selection with
     * `description`; otherwise `change` with ticked opened `files`.
     */
    input: {
      change?: string;
      inventory?: string;
      shelf?: boolean;
      files?: string[];
      description?: string;
      unchanged?: UnchangedChoice;
      reopen?: boolean;
    };
    reply: PlanReply;
  };
  /** A changelist's pending resolves, by its row or by a `target` (see `SubmitFiles.target`). */
  resolve: { input: { change?: string; target?: string } & Paged; reply: ResolvePage };
  /** `files` ticked rows; none with `preview` (the `resolve` reply's) means every pending resolve. */
  "resolve-plan": {
    input: { mode: ResolveChoice; files: string[]; preview?: string };
    reply: PlanReply;
  };
  "file-integration": { input: { action: IntegrationAction; file: string }; reply: None };
  image: { input: { file: string }; reply: { image: ImagePair; limits: string } };
  /**
   * A file's revisions or folder history (`file`), else submitted history of
   * the workspace, filtered by a depot-syntax `path`, a `user` and a typed
   * `from`/`to` change range (checked by core's `parseHistorySearch`).
   */
  history: {
    input: { file?: string; path?: string; user?: string; from?: string; to?: string } & Paged;
    reply: RowPage;
  };
  "history-compare": { input: { before: string; after: string }; reply: None };
  "history-open": { input: { id: string }; reply: None };
  preview: { input: { id: string } & Paged; reply: RowPage };
  "submit-review": { input: { id: string }; reply: { notice: string } };
  /** `report`: the id to page the per-file result with `report`, when there is one. */
  apply: { input: { id: string }; reply: { notice: string; report?: string } };
  "workspace-template": {
    input: { name: string; template?: string };
    reply: { fields: WorkspaceFields };
  };
  "change-info": { input: { change: string }; reply: { description: string } };
  "change-review": { input: { change: string; shelf?: boolean }; reply: None };
  "file-review": { input: { file: string }; reply: None };
  /** `submit`: set for a submit's result, with what it offers next. */
  report: {
    input: { id: string } & Paged;
    reply: RowPage & { title: string; notice: string; submit?: SubmitResult };
  };
  /**
   * A changelist's (or shelf's) files to submit, held in main with their
   * selection, every file selected at first; by its row, or by a `target`
   * (a submit result's pending change, for a retry).
   */
  "submit-inventory": {
    input: { change?: string; shelf?: boolean; target?: string };
    reply: SubmitFiles;
  };
  /** A page of an inventory; `toggle` flips a file (and its moved-pair mate), `all` sets every file. */
  "submit-files": {
    input: { inventory: string; toggle?: string; all?: boolean } & Paged;
    reply: SubmitFiles;
  };
  /** "Sync these files, then preview resolves": a plan to sync a refused submit's files. */
  "sync-resolve-plan": { input: { target: string }; reply: PlanReply };
  /** The three-way view of a manual merge waiting to run its tool, when there is one. */
  merge: { input: None; reply: { merge?: MergeView } };
  /** One `CHUNK` of side `side`'s patch. */
  "merge-chunk": { input: { id: string; side: number; index: number }; reply: { text: string } };
  /**
   * Continue to the merge tool or cancel the merge. Accepting the tool's
   * result is a native dialog; nothing here can grant it.
   */
  "merge-answer": { input: { id: string; answer: "continue" | "cancel" }; reply: None };
  /**
   * The review files a stream shows (`files`, at most 64 file handles: their
   * diffs load) and those it only needs counts for (`counts`, at most 64).
   */
  "review-visible": { input: { files: string[]; counts?: string[] }; reply: None };
  /** One `CHUNK` of a loaded file's patch; a file that is not loaded is refused. */
  "review-patch": {
    input: { file: string; index: number };
    reply: { diff: string; length: number; text: string };
  };
  /** Toggle the file's reviewed mark in core's shared store. */
  "review-mark": { input: { file: string }; reply: { reviewed: boolean } };
  /** `expand`: the next context step (core's `nextContext`); `ignore`: whitespace. */
  "review-options": {
    input: { expand?: boolean; ignore?: boolean };
    reply: { context: number | "file"; ignore: boolean };
  };
  /**
   * Search every review file's displayed diff from line `index` of `file`
   * (the previous match, for find next), or from the start of `file`.
   */
  "review-search": { input: { query: string; file?: string; index?: number }; reply: ReviewHit };
  /** Open the review file's workspace copy at `line` in the editor; main resolves the path. */
  "review-editor": { input: { file: string; line?: number }; reply: None };
  /** The selected review file's depot revisions, as history handles for `history-compare`. */
  "review-versions": { input: Paged; reply: RowPage & { path: string } };
}
/** A search match: the file, the line as the diff shows it, and where to search on from. */
export interface ReviewHit {
  match?: {
    file: string;
    path: string;
    side: "old" | "new";
    line: number;
    index: number;
    text: string;
  };
}
/** Tool actions on the open review, answered by the window's review state (`main/review.ts`). */
export const REVIEW_ACTIONS = [
  "review-visible",
  "review-patch",
  "review-mark",
  "review-options",
  "review-search",
  "review-editor",
] as const satisfies readonly (keyof ToolRequests)[];
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];
export type ToolAction = keyof ToolRequests;
export type ToolInput<A extends ToolAction> = ToolRequests[A]["input"];
export type ToolOutput<A extends ToolAction> = ToolRequests[A]["reply"];

export type NoteRequest =
  | NoteWrite
  | { action: "list"; offset: number }
  | { action: "copy"; format: "markdown" | "text" }
  | { action: "jump"; id: string };
export interface NoteReply {
  rows?: NoteView[];
  total?: number;
  counts?: Record<string, number>;
  inline?: NoteView[];
  /** Inline notes of every review file by file handle, for the multi-file stream. */
  byFile?: Record<string, NoteView[]>;
  jump?: Awaited<ReturnType<import("@rip4/core").ShellController["notes"]["jump"]>> & {
    diffId?: string;
    /** The note's review file, now selected. */
    file?: string;
  };
}

export type { NoteKind, NoteView } from "@rip4/core";

/**
 * The catalogue commands the desktop offers in its palette, help and keyboard
 * shortcuts. Titles and keys come from core's catalogue through the `commands`
 * request (the sandboxed renderer cannot import core); the window runs the UI
 * ones itself and sends `MAIN_COMMANDS` to main by id.
 */
export const DESKTOP_COMMANDS = [
  "palette",
  "help",
  "workspace",
  "next-workspace",
  "next-change",
  "previous-change",
  "manage",
  "changelists",
  "submit",
  "resolve",
  "files",
  "scan-local",
  "history",
  "swarm-reviews",
  "split-diff",
  "next-file",
  "previous-file",
  "next-hunk",
  "previous-hunk",
  "find-diff",
  "find-next",
  "expand-diff",
  "whitespace",
  "reviewed",
  "editor",
  "versions",
  "notes",
  "refresh",
  "cancel",
  "theme",
  "connections",
] as const satisfies readonly import("@rip4/core").CommandId[];
export type DesktopCommand = (typeof DESKTOP_COMMANDS)[number];
/** The commands main runs; every other desktop command changes only the window. */
export const MAIN_COMMANDS = [
  "next-workspace",
  "next-change",
  "previous-change",
  "refresh",
  "cancel",
  "theme",
] as const satisfies readonly DesktopCommand[];
export type MainCommand = (typeof MAIN_COMMANDS)[number];
export interface CommandInfo {
  id: DesktopCommand;
  title: string;
  group: string;
  /** Keys in the catalogue's form (`shift+j`, `ctrl+p`), after `keys.json` overrides. */
  keys: string[];
  /** The same keys as the window shows them (`J`, `Ctrl+P`). */
  labels: string[];
}
export interface CommandList {
  commands: CommandInfo[];
  /** Why `keys.json` was not used (the defaults apply); empty when it was. */
  error: string;
}
