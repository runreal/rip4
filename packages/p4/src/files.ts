import { P4CommandError, type P4, type P4Message } from "./client.ts";
import {
  changeArg,
  fileArgument,
  fileIdentity,
  isFileType,
  type ChangeNumber,
  type FileIdentity,
} from "./changelists.ts";
import { checkedFile } from "./submit.ts";
import { Severity, type CommandArg, type Output, type TaggedRecord } from "./transport.ts";

export type FileScope =
  | { readonly kind: "literal"; readonly file: FileIdentity }
  | { readonly kind: "children" | "recursive"; readonly directory: FileIdentity };
function exactPath(file: FileIdentity): CommandArg {
  checkedFile(file);
  if (file.bytes) {
    if (!/^(?:[a-f0-9]{2})+$/.test(file.bytes) || file.key !== `bytes:${file.bytes}`)
      throw new Error("Invalid raw depot identity");
    const bytes = Buffer.from(file.bytes, "hex");
    if (new TextDecoder().decode(bytes) !== file.path)
      throw new Error("Raw path does not match its display identity");
    return bytes;
  }
  return fileArgument(file);
}
export function fileScope(scope: FileScope): CommandArg {
  if (scope.kind === "literal") return exactPath(scope.file);
  const directory = exactPath(scope.directory);
  const tail = scope.directory.path.endsWith("/") ? "" : "/";
  const end = tail + (scope.kind === "recursive" ? "..." : "*");
  return typeof directory === "string"
    ? directory + end
    : Buffer.concat([directory, Buffer.from(end)]);
}
export function workspaceLiteral(client: string, relative: string): FileIdentity {
  if (
    !client ||
    /[\s@#%*/\\:]/u.test(client) ||
    !relative ||
    relative
      .split("/")
      .some((part) => !part || part === "." || part === ".." || part.includes("...")) ||
    /[\r\n\0\\]/.test(relative)
  )
    throw new Error("Choose an exact workspace-relative file path");
  return fileIdentity({
    depotFile: `//${client}/${relative.replace(/[%#@*]/g, (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase())}`,
  });
}

export interface FileFacts {
  readonly file: FileIdentity;
  readonly local?: FileIdentity;
  readonly head?: number;
  readonly have?: number;
  readonly type?: string;
  readonly change?: ChangeNumber;
  readonly action?: string;
  readonly headAction?: string;
  readonly moved?: FileIdentity;
  readonly others: number;
  readonly oursLocked: boolean;
  readonly othersLocked: boolean;
  readonly raw: Readonly<TaggedRecord>;
}
const number = (value: string | undefined) =>
  value && /^\d+$/.test(value) ? Number(value) : undefined;
export const FILE_FIELDS = [
  "depotFile",
  "clientFile",
  "headRev",
  "haveRev",
  "headType",
  "headAction",
  "action",
  "change",
  "otherOpen",
  "ourLock",
  "otherLock",
  "movedFile",
] as const;
export type FileField = (typeof FILE_FIELDS)[number];
export async function* fileFacts(
  p4: P4,
  scope: FileScope,
  options: {
    opened?: boolean;
    mapped?: boolean;
    filter?: string;
    fields?: readonly FileField[];
  } = {},
): AsyncGenerator<FileFacts> {
  const { opened, mapped, filter, fields = FILE_FIELDS } = options;
  if (fields.some((key) => !FILE_FIELDS.includes(key)))
    throw new Error("Invalid fstat field selection");
  const args = [
    "-T",
    [...new Set(["depotFile", ...fields])].join(","),
    ...(opened ? ["-Ro"] : []),
    ...(mapped ? ["-Rc"] : []),
    ...(filter ? ["-F", filter] : []),
    fileScope(scope),
  ];
  for await (const output of p4.outputs("fstat", args)) {
    if (output.kind === "message" && output.severity >= Severity.Failed)
      throw new P4CommandError("fstat", args, [output]);
    if (output.kind !== "stat" || !output.record.depotFile) continue;
    const raw = Object.freeze(output.record),
      head = number(raw.headRev),
      have = number(raw.haveRev);
    const change = raw.change === "default" ? "default" : number(raw.change);
    yield {
      ...(raw.clientFile ? { local: fileIdentity(output.record, "clientFile") } : {}),
      file: fileIdentity(output.record),
      ...(head === undefined ? {} : { head }),
      ...(have === undefined ? {} : { have }),
      ...(raw.headType ? { type: raw.headType } : {}),
      ...(raw.action ? { action: raw.action } : {}),
      ...(raw.headAction ? { headAction: raw.headAction } : {}),
      ...(raw.movedFile ? { moved: fileIdentity(output.record, "movedFile") } : {}),
      ...(change === undefined ? {} : { change }),
      others: number(raw.otherOpen) ?? 0,
      oursLocked: "ourLock" in raw,
      othersLocked: "otherLock" in raw,
      raw,
    };
  }
}
export interface SizeResult {
  readonly file: FileIdentity;
  readonly bytes: number;
  readonly revision: number;
}
export async function fileSizes(
  p4: P4,
  targets: readonly FileIdentity[],
): Promise<readonly SizeResult[]> {
  const { records } = await p4.run(
    "sizes",
    targets.map((file) => fileScope({ kind: "literal", file })),
  );
  return records.flatMap((raw) => {
    const revision = number(raw.rev),
      bytes = number(raw.fileSize);
    return raw.depotFile && revision !== undefined && bytes !== undefined
      ? [{ file: fileIdentity(raw), revision, bytes }]
      : [];
  });
}
export interface FileEvent {
  readonly file: FileIdentity;
  readonly local?: FileIdentity;
  readonly action: string;
  readonly type?: string;
  readonly raw: Readonly<TaggedRecord>;
}
export type FileOutput =
  | { kind: "file"; row: FileEvent }
  | { kind: "diagnostic"; message: P4Message; failed: boolean }
  | Extract<Output, { kind: "progress" | "info" }>;
export type EditFile =
  | { kind: "edit" | "delete"; change: ChangeNumber; type?: string }
  | { kind: "move"; change: ChangeNumber; destination: FileIdentity; type?: string };
export type ScanAction = "add" | "edit" | "delete";
export type ScanCommand = "status" | "reconcile" | "clean";
/**
 * One exact local file, in the absolute local syntax the server reported
 * (`clientFile` or `where`'s `path`).
 *
 * Observed on p4d 2026.1/3141402 with stock p4 and P4API: `add`, `reconcile`
 * and `status` refuse a local name containing @ # % * unless given `-f`, and
 * with `-f` (and always for `clean`) an exact client- or depot-syntax argument
 * is taken literally, so `//ws/a%40b` names the local file `a%40b`. An
 * absolute local path names the file exactly, except that `reconcile -f`,
 * `status -f` and `clean` still expand `*` in it (`a*b` also matched `aXXb`),
 * while `add -f` does not. A local target therefore refuses `*` and `...`
 * where the command expands them.
 */
export interface LocalTarget {
  readonly kind: "local";
  readonly path: string;
}
const localTarget = (target: LocalTarget, literalStar: boolean): string => {
  const path = target.path;
  if (
    !path ||
    !(path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) ||
    /[\0\r\n]/.test(path) ||
    path.includes("...") ||
    (!literalStar && path.includes("*"))
  )
    throw new Error("Choose an exact local workspace file");
  return path;
};
/** Whether `scanFiles` can address this local path exactly (no `*` or `...`). */
export const scanTargetable = (path: string) => !path.includes("*") && !path.includes("...");
/** `add -f`: open exact local files for add; @ # % * in their names stay literal. */
export function addFiles(
  p4: P4,
  operation: { change: ChangeNumber; type?: string },
  files: readonly LocalTarget[],
): AsyncIterable<FileOutput> {
  if (!files.length) throw new Error("Select exact files");
  if (operation.type && !isFileType(operation.type))
    throw new Error("Enter a Perforce file type, e.g. binary+l");
  return records(p4, "add", [
    "-f",
    "-c",
    changeArg(operation.change),
    ...(operation.type ? ["-t", operation.type] : []),
    ...files.map((file) => localTarget(file, true)),
  ]);
}
async function* records(p4: P4, command: string, args: CommandArg[]): AsyncGenerator<FileOutput> {
  for await (const output of p4.outputs(command, args, { progress: true })) {
    if (output.kind === "stat" && output.record.depotFile) {
      const raw = Object.freeze(output.record);
      yield {
        kind: "file",
        row: {
          file: fileIdentity(output.record),
          ...(raw.clientFile ? { local: fileIdentity(output.record, "clientFile") } : {}),
          action: raw.action ?? "",
          ...(raw.type ? { type: raw.type } : {}),
          raw,
        },
      };
    } else if (output.kind === "message") {
      const { kind: _, ...message } = output;
      const failed =
        message.severity >= Severity.Failed ||
        message.id === 7124 ||
        (message.severity === Severity.Warning &&
          /can't edit exclusive file already opened|not opened.*P4IGNORE|can't clobber/i.test(
            message.text,
          ));
      yield { kind: "diagnostic", message, failed };
    } else if (output.kind === "progress" || output.kind === "info") yield output;
  }
}
export function editFiles(
  p4: P4,
  operation: EditFile,
  files: readonly FileIdentity[],
): AsyncIterable<FileOutput> {
  if (!files.length || (operation.kind === "move" && files.length !== 1))
    throw new Error("Select exact files; move needs one source");
  if (operation.type && (!isFileType(operation.type) || operation.kind === "delete"))
    throw new Error("Enter a Perforce file type, e.g. binary+l");
  return records(p4, operation.kind, [
    "-c",
    changeArg(operation.change),
    ...(operation.type ? ["-t", operation.type] : []),
    ...files.map((file) => fileScope({ kind: "literal", file })),
    ...(operation.kind === "move"
      ? [fileScope({ kind: "literal", file: operation.destination })]
      : []),
  ]);
}
const actionFlags = { add: "-a", edit: "-e", delete: "-d" } as const;
export function scanFiles(
  p4: P4,
  command: ScanCommand,
  targets: readonly (FileScope | LocalTarget)[],
  settings: { preview?: boolean; actions?: readonly ScanAction[]; change?: ChangeNumber } = {},
) {
  if (!targets.length) throw new Error("Choose a file or a folder explicitly");
  // An exact client- or depot-syntax file is taken literally under -f (see
  // LocalTarget), so exact files are named by their local path.
  if (targets.some((target) => target.kind === "literal"))
    throw new Error("Name an exact file by its local path");
  if (
    !settings.preview &&
    command !== "status" &&
    targets.some((target) => target.kind !== "local")
  )
    throw new Error("Apply only exact reviewed paths");
  if (command === "clean" && settings.change !== undefined)
    throw new Error("Clean does not open a change");
  const actions = settings.actions ?? ["add", "edit", "delete"];
  if (!actions.length) throw new Error("Choose an action to scan");
  return records(p4, command, [
    ...(command !== "status" && settings.preview ? ["-n"] : []),
    // clean has no -f; it already treats local names literally.
    ...(command === "clean" ? [] : ["-f"]),
    ...actions.map((action) => actionFlags[action]),
    ...(settings.change === undefined ? [] : ["-c", changeArg(settings.change)]),
    ...targets.map((target) =>
      target.kind === "local" ? localTarget(target, false) : fileScope(target),
    ),
  ]);
}
