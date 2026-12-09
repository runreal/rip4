import { P4CommandError, type P4, type P4Message } from "./client.ts";
import {
  DescribeSchema,
  FstatSchema,
  OpenedSchema,
  type ChangeDescription,
  type FileStat,
  type OpenedFile,
} from "./records.ts";
import { parse } from "./schema.ts";
import { Severity, rawBytes, setField, type CommandArg, type TaggedRecord } from "./transport.ts";

export type ChangeNumber = number | "default";
export function changeArg(change: ChangeNumber): string {
  if (change !== "default" && (!Number.isSafeInteger(change) || change < 1))
    throw new Error("Enter a positive changelist number");
  return String(change);
}

/** A Perforce file type as `add -t`, `edit -t` and `reopen -t` take it, such as `binary+l`. */
export const isFileType = (value: string) => /^[a-zA-Z0-9]+(?:\+[a-zA-Z0-9]+)?$/.test(value);
export interface FileIdentity {
  readonly path: string;
  readonly key: string;
  readonly bytes?: string;
}
export function fileIdentity(record: TaggedRecord, field = "depotFile"): FileIdentity {
  const path = record[field] ?? "";
  const exact = rawBytes(record, field);
  const bytes = exact && Buffer.from(exact).toString("hex");
  return Object.freeze({
    path,
    key: bytes ? `bytes:${bytes}` : `text:${path}`,
    ...(bytes ? { bytes } : {}),
  });
}
export const fileArgument = (file: FileIdentity): CommandArg =>
  file.bytes ? Buffer.from(file.bytes, "hex") : file.path;

export async function openedWithIdentity(
  p4: P4,
  options: { change?: ChangeNumber; all?: boolean; user?: string } = {},
): Promise<(OpenedFile & { identity: FileIdentity; movedIdentity?: FileIdentity })[]> {
  const args = [
    ...(options.all ? ["-a"] : []),
    ...(options.change !== undefined ? ["-c", changeArg(options.change)] : []),
    ...(options.user ? ["-u", options.user] : []),
  ];
  return p4.openedRecords(args).then((records) =>
    records.map((record) => ({
      ...parse(OpenedSchema, record, { strict: p4.strictSchemas }),
      identity: fileIdentity(record),
      ...(record.movedFile ? { movedIdentity: fileIdentity(record, "movedFile") } : {}),
    })),
  );
}

/**
 * The files open in one change of the bound workspace with their workspace
 * mappings, in one command: `fstat -Ro -e <change> //...` (-Ro: open in this
 * workspace). It answers what `opened -c` and a following `fstat` of the same
 * files would, in one round trip (R06-12). Observed on 2026.1/3141402: the
 * same files and actions as `opened -c`; `clientFile` is the local path;
 * `haveRev` is absent for an add (opened says "none"); an empty change is a
 * warning, not an error; the server time does not grow with the depot (19 ms
 * with 1,000 and with 50,000 depot files for a 200-file change).
 */
export async function openedWithMappings(
  p4: P4,
  change: ChangeNumber,
): Promise<
  (FileStat & {
    identity: FileIdentity;
    movedIdentity?: FileIdentity;
    record: Readonly<TaggedRecord>;
  })[]
> {
  const { records } = await p4.run("fstat", ["-Ro", "-e", changeArg(change), "//..."]);
  return records
    .filter((record) => record.depotFile && record.action)
    .map((record) => ({
      ...parse(FstatSchema, record, { strict: p4.strictSchemas }),
      identity: fileIdentity(record),
      ...(record.movedFile ? { movedIdentity: fileIdentity(record, "movedFile") } : {}),
      record,
    }));
}

export async function describeWithIdentity(
  p4: P4,
  change: number,
  shelved = false,
): Promise<ChangeDescription & { identities: readonly FileIdentity[] }> {
  const args = ["-s", ...(shelved ? ["-S"] : []), changeArg(change)];
  const { records, warnings } = await p4.run("describe", args);
  const record = records[0];
  if (!record)
    throw new P4CommandError(
      "describe",
      args,
      warnings.length
        ? warnings
        : [
            {
              severity: Severity.Failed,
              generic: 0,
              text: shelved ? "Shelf not found" : "Changelist not found",
            },
          ],
    );
  const parsed = parse(DescribeSchema, record, { strict: p4.strictSchemas });
  const identities = Object.keys(record)
    .flatMap((key) => {
      const index = /^depotFile(\d+)$/.exec(key)?.[1];
      return index === undefined ? [] : [{ index: Number(index), file: fileIdentity(record, key) }];
    })
    .sort((a, b) => a.index - b.index)
    .map((item) => item.file);
  return { ...parsed, identities };
}

export const describeShelf = (p4: P4, change: number) => describeWithIdentity(p4, change, true);

export async function editChange(p4: P4, change: number, description: string) {
  if (!description.trim() || description.includes("\0")) throw new Error("Enter a description");
  const target = changeArg(change);
  const basis = (await p4.run("change", ["-o", target])).records[0];
  if (!basis || basis.Change !== target || basis.Status !== "pending")
    throw new Error("Only an existing pending changelist can be edited");
  const form: TaggedRecord = Object.create(null);
  for (const [key, value] of Object.entries(basis)) {
    const exact = rawBytes(basis, key);
    if (exact) setField(form, key, exact);
    else form[key] = value;
  }
  form.Description = description;
  // The transport form writer uses text fields. Never round-trip lossy data.
  if (Object.keys(form).some((key) => key !== "Description" && rawBytes(form, key)))
    throw new Error("Use stock p4 to edit this changelist without losing non-UTF-8 fields");
  const result = await p4.run("change", ["-i"], { input: form });
  if (result.warnings.length) throw new P4CommandError("change", ["-i"], result.warnings);
}

export async function deleteChange(p4: P4, change: number) {
  const target = changeArg(change);
  const form = (await p4.run("change", ["-o", target])).records[0];
  if (!form || form.Change !== target || form.Status !== "pending")
    throw new Error("Only an existing pending changelist can be deleted");
  if ((await openedWithIdentity(p4, { all: true, change })).length)
    throw new Error("Only an empty changelist can be deleted");
  // Stock p4 also atomically refuses deletion if a shelf or a new open exists.
  const result = await p4.run("change", ["-d", target]);
  if (result.warnings.length) throw new P4CommandError("change", ["-d", target], result.warnings);
}

export type FileMutation =
  | { kind: "move"; target: ChangeNumber; type?: string }
  | { kind: "type"; type: string }
  | { kind: "shelve"; change: number }
  | { kind: "unshelve"; change: number; target: ChangeNumber }
  | { kind: "delete-shelf"; change: number }
  | { kind: "revert"; change: ChangeNumber; unchanged?: boolean }
  | { kind: "lock" | "unlock"; change: ChangeNumber };
export type FileMutationEvent =
  | { kind: "file"; identity: FileIdentity; record: Readonly<TaggedRecord> }
  | { kind: "diagnostic"; message: P4Message; identity?: FileIdentity; failed: boolean };

export async function* changeFiles(
  p4: P4,
  operation: FileMutation,
  files: readonly FileIdentity[],
): AsyncGenerator<FileMutationEvent> {
  if (!files.length) throw new Error("Select at least one file");
  const command =
    operation.kind === "move" || operation.kind === "type"
      ? "reopen"
      : operation.kind === "delete-shelf"
        ? "shelve"
        : operation.kind;
  const args: CommandArg[] = [];
  switch (operation.kind) {
    case "type":
      break;
    case "move":
      args.push("-c", changeArg(operation.target));
      break;
    case "shelve":
      args.push("-c", changeArg(operation.change));
      break;
    case "delete-shelf":
      args.push("-d", "-c", changeArg(operation.change));
      break;
    case "unshelve":
      args.push("-s", changeArg(operation.change), "-c", changeArg(operation.target));
      break;
    default:
      if (operation.kind === "revert" && operation.unchanged) args.push("-a");
      args.push("-c", changeArg(operation.change));
  }
  if ((operation.kind === "move" || operation.kind === "type") && operation.type) {
    if (!isFileType(operation.type))
      throw new Error("Enter a Perforce file type such as text or binary+l");
    args.push("-t", operation.type);
  }
  // Only literal depot paths observed in opened/describe are accepted (wildcards/revisions are not plans).
  for (const file of files) {
    if (!file.path.startsWith("//") || /[\0\r\n*#@]|\.\.\./.test(file.path))
      throw new Error("Expected exact depot file paths");
  }
  args.push(...files.map(fileArgument));
  const byPath = new Map<string, FileIdentity | undefined>();
  for (const file of files) byPath.set(file.path, byPath.has(file.path) ? undefined : file);
  for await (const output of p4.outputs(command, args)) {
    if (output.kind === "stat" && output.record.depotFile) {
      yield {
        kind: "file",
        identity: fileIdentity(output.record),
        record: Object.freeze(output.record),
      };
    } else if (output.kind === "message" && output.severity >= Severity.Warning) {
      const { kind: _kind, ...message } = output;
      const named = /^(\/\/[^\r\n]+?) - /.exec(message.text)?.[1];
      const identity = named ? byPath.get(named) : undefined;
      // The official server reports contention as a warning even with exit zero.
      const failed =
        message.severity >= Severity.Failed ||
        message.id === 7124 ||
        (message.generic === 0 &&
          !!identity &&
          / - can't edit exclusive file already opened$/i.test(message.text));
      yield { kind: "diagnostic", message, failed, ...(identity ? { identity } : {}) };
    }
  }
}
