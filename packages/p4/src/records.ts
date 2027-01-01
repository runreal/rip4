// Observed output schemas for the commands the TUI's first screens need.
// Provenance: tagged output of official P4D 2026.1/3089746 on a disposable
// loopback server (packages/testkit), cross-checked with the public command
// reference. Optional fields are those seen only in some states.
import {
  changeRef,
  epoch,
  flag,
  int,
  oneOf,
  opt,
  rev,
  schema,
  str,
  words,
  type Infer,
} from "./schema.ts";

export const InfoSchema = schema("info", {
  userName: str,
  clientName: str,
  clientRoot: opt(str),
  clientCwd: str,
  clientHost: str,
  clientAddress: str,
  clientCase: opt(str),
  clientLock: opt(str),
  clientStream: opt(str),
  peerAddress: opt(str),
  serverAddress: opt(str),
  serverVersion: str,
  serverDate: str,
  serverRoot: opt(str),
  serverUptime: opt(str),
  serverLicense: opt(str),
  serverServices: opt(str),
  // Observed on 2026.1/3141402: `ServerID` (capital S) and `serverName` appear
  // once `p4 serverid` is set; `serverEncryption` and `serverCertExpires` on ssl.
  ServerID: opt(str),
  serverName: opt(str),
  // Observed on 2026.1/3141402 with `auth.id` set, which commit, edge and replica servers share.
  serverCluster: opt(str),
  serverEncryption: opt(str),
  serverCertExpires: opt(str),
  caseHandling: str,
  tzoffset: opt(int),
  security: opt(str),
  password: opt(str),
  unicode: opt(str),
  monitor: opt(str),
  extensionsSupport: opt(str),
  unloadSupport: opt(str),
  allowStreamSpecInteg: opt(str),
  parentViewDefault: opt(str),
  // Observed from the official 2026.1/3141402 Linux p4d in both transports.
  memoryManager: opt(str),
  transportInfo: opt(str),
  // On the same pinned server these appear after depot activity.
  depotStats: opt(str),
  depotStatsEnc: opt(str),
  resourcePressureCPU: opt(str),
  resourcePressureMem: opt(str),
  resourcePressureLastUpdate: opt(str),
});
export type Info = Infer<typeof InfoSchema>;

export const ClientSummarySchema = schema(
  "clients",
  {
    client: str,
    Owner: str,
    Root: str,
    Host: str,
    Description: str,
    Options: words,
    SubmitOptions: str,
    LineEnd: str,
    Type: opt(str),
    Backup: opt(str),
    Stream: opt(str),
    Update: epoch,
    Access: epoch,
  },
  // `AltRoots0`, `AltRoots1` when set; observed on 2026.1/3141402.
  { AltRoots: { AltRoots: str } },
);
export type ClientSummary = Infer<typeof ClientSummarySchema>;

/** `client -o`. Dates in spec forms are formatted in the server's time zone. */
export const ClientSpecSchema = schema(
  "client",
  {
    Client: str,
    Owner: str,
    Root: str,
    Host: opt(str),
    Description: opt(str),
    Options: words,
    SubmitOptions: str,
    LineEnd: str,
    Type: opt(str),
    Backup: opt(str),
    Stream: opt(str),
    Update: opt(str),
    Access: opt(str),
  },
  { View: { View: str }, AltRoots: { AltRoots: str } },
);
export type ClientSpec = Infer<typeof ClientSpecSchema>;

const changeStatus = oneOf("pending", "submitted", "shelved");

export const ChangeSchema = schema("changes", {
  change: int,
  time: epoch,
  user: str,
  client: str,
  status: changeStatus,
  changeType: oneOf("public", "restricted"),
  desc: str,
  /** Present when a pending change has shelved files. */
  shelved: flag,
  path: opt(str),
});
export type Change = Infer<typeof ChangeSchema>;

export const DescribeSchema = schema(
  "describe",
  {
    change: int,
    time: epoch,
    user: str,
    client: str,
    status: changeStatus,
    changeType: oneOf("public", "restricted"),
    desc: str,
    shelved: flag,
    path: opt(str),
    oldChange: opt(int),
  },
  {
    jobs: { job: str, jobstat: str },
    files: {
      depotFile: str,
      action: str,
      type: str,
      rev,
      fileSize: opt(int),
      digest: opt(str),
    },
  },
);
export type ChangeDescription = Infer<typeof DescribeSchema>;

export const OpenedSchema = schema("opened", {
  depotFile: str,
  clientFile: str,
  rev,
  haveRev: rev,
  action: str,
  change: changeRef,
  type: str,
  user: str,
  client: str,
  movedFile: opt(str),
  ourLock: flag,
});
export type OpenedFile = Infer<typeof OpenedSchema>;

export const FstatSchema = schema(
  "fstat",
  {
    depotFile: str,
    clientFile: opt(str),
    isMapped: flag,
    headAction: opt(str),
    headType: opt(str),
    headTime: opt(epoch),
    headModTime: opt(epoch),
    headRev: opt(int),
    headChange: opt(int),
    haveRev: opt(rev),
    action: opt(str),
    actionOwner: opt(str),
    change: opt(changeRef),
    type: opt(str),
    workRev: opt(int),
    otherOpen: opt(int),
    ourLock: flag,
    otherLock: flag,
    movedFile: opt(str),
    // On an open move/add or move/delete with -Ro, and `resolved` once a
    // resolve was done; observed on 2026.1/3141402 (R06-12).
    movedRev: opt(int),
    resolved: flag,
    fileSize: opt(int),
    digest: opt(str),
  },
  { others: { otherOpen: str, otherAction: str, otherChange: changeRef, otherLock: opt(str) } },
);
export type FileStat = Infer<typeof FstatSchema>;

export const SyncSchema = schema("sync", {
  depotFile: str,
  clientFile: str,
  rev: int,
  action: oneOf("added", "updated", "deleted", "refreshed"),
  change: opt(int),
  fileSize: opt(int),
  totalFileSize: opt(int),
  totalFileCount: opt(int),
});
export type SyncedFile = Infer<typeof SyncSchema>;

/** What `sync -q` sends in place of the files; nothing when there is nothing to do. */
export const SyncTotalsSchema = schema("sync", {
  totalFileCount: int,
  totalFileSize: int,
  change: opt(int),
});

export const PrintSchema = schema("print", {
  depotFile: str,
  // `none` for a file that a shelf adds.
  rev,
  change: int,
  action: str,
  type: str,
  time: epoch,
  fileSize: opt(int),
  dataSize: opt(int),
});
export type PrintedFile = Infer<typeof PrintSchema> & { content: Uint8Array };

export const OpenResultSchema = schema("open", {
  depotFile: str,
  clientFile: str,
  workRev: opt(int),
  haveRev: opt(rev),
  action: str,
  oldAction: opt(str),
  type: opt(str),
});
export type OpenResult = Infer<typeof OpenResultSchema>;

/** `change -o`: a form, edited and sent back with `change -i`. */
export const ChangeSpecSchema = schema(
  "change",
  {
    Change: str,
    Client: str,
    User: str,
    Status: str,
    Description: str,
    Date: opt(str),
    Type: opt(str),
    shelveAccess: opt(str),
    shelveUpdate: opt(str),
  },
  { Files: { Files: str }, Jobs: { Jobs: str }, extraTags: { extraTag: str, extraTagType: str } },
);
export type ChangeSpec = Infer<typeof ChangeSpecSchema>;

// Workspace queries. Observed on official P4D/MACOSX12ARM64/2026.1/3141402 with
// `p4 -ztag` against the seeded lab server and through both transports in
// test/conformance.ts.

/** `spec -o client`: the server's client form definition, as indexed lines. */
export const SpecDefinitionSchema = schema(
  "spec",
  { Comments: opt(str), altArg: opt(str) },
  {
    Fields: { Fields: str },
    Words: { Words: str },
    Formats: { Formats: str },
    Values: { Values: str },
  },
);
export type SpecDefinition = Infer<typeof SpecDefinitionSchema>;

/**
 * `where`. An exclusion line in the view is reported as its own record carrying
 * a valueless `unmap` tag; the depot path itself is not prefixed with `-` in
 * tagged output (observed on 2026.1/3141402).
 */
export const WhereSchema = schema("where", {
  depotFile: str,
  clientFile: str,
  path: str,
  unmap: flag,
});
export type WhereMapping = Infer<typeof WhereSchema>;

export const HaveSchema = schema("have", {
  depotFile: str,
  clientFile: str,
  path: str,
  haveRev: int,
  syncTime: epoch,
});
export type HaveRecord = Infer<typeof HaveSchema>;

export const DirsSchema = schema("dirs", { dir: str });

/**
 * `streams`. A mainline reports `Parent none` and `baseParent none`;
 * `firmerThanParent` is `n/a`, `true` or `false`; `desc` is sent empty when
 * the stream has no description.
 */
export const StreamSchema = schema("streams", {
  Stream: str,
  Update: epoch,
  Access: epoch,
  Owner: str,
  Name: str,
  Parent: str,
  Type: str,
  desc: str,
  Options: words,
  firmerThanParent: str,
  changeFlowsToParent: str,
  changeFlowsFromParent: str,
  baseParent: str,
  ParentView: str,
});
export type StreamRecord = Infer<typeof StreamSchema>;

/** Tagged stock p4d 2026.1 `files` output. */
export const FilesSchema = schema("files", {
  depotFile: str,
  rev: int,
  change: int,
  action: str,
  type: str,
  time: epoch,
});
export type DepotFile = Infer<typeof FilesSchema>;

/** `diff2`. A pair without a counterpart has the fields of one side only. */
export const Diff2Schema = schema("diff2", {
  status: oneOf("content", "types", "identical", "left only", "right only"),
  depotFile: opt(str),
  rev: opt(int),
  type: opt(str),
  depotFile2: opt(str),
  rev2: opt(int),
  type2: opt(str),
});
export type Diff2Record = Infer<typeof Diff2Schema>;

/** `property -l -n`. */
export const PropertySchema = schema("property", {
  name: str,
  sequence: int,
  value: str,
  time: epoch,
  modified: str,
  modifiedBy: str,
  // Observed on 2026.1/3141402 for a value set for one user (-u) or group (-g).
  appliesToType: opt(str),
  appliesTo: opt(str),
});
export type PropertyRecord = Infer<typeof PropertySchema>;
