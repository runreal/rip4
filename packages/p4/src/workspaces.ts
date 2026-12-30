import type { P4, P4Message } from "./client.ts";
import { parse } from "./schema.ts";
import {
  ClientSpecSchema,
  DirsSchema,
  HaveSchema,
  SpecDefinitionSchema,
  StreamSchema,
  SyncSchema,
  WhereSchema,
  type StreamRecord,
  type SyncedFile,
} from "./records.ts";
import { rawBytes, type CommandArg, type RunOptions, type TaggedRecord } from "./transport.ts";

export interface ClientField {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly values: readonly string[];
}
export interface WorkspaceSpec {
  readonly name: string;
  readonly root: string;
  readonly options: string;
  readonly lineEnd: string;
  readonly view: readonly string[];
  readonly altRoots: readonly string[];
  readonly stream?: string;
  readonly fields: Readonly<TaggedRecord>;
}
export interface WorkspaceDraft {
  description?: string;
  name: string;
  root: string;
  options: string;
  lineEnd: string;
  view: readonly string[];
  altRoots?: readonly string[];
  stream?: string;
}
export interface SyncOptions extends RunOptions {
  preview?: boolean;
  force?: boolean;
  metadataOnly?: boolean;
}
export type SyncEvent =
  | { kind: "file"; file: SyncedFile; depotBytes?: Uint8Array; clientBytes?: Uint8Array }
  | { kind: "notice"; message: P4Message; path?: string; reason?: "clobber" };

export const syncArgs = (paths: readonly CommandArg[], options: SyncOptions = {}) => {
  if (options.force && options.metadataOnly)
    throw new Error("Force and metadata-only sync are separate modes");
  return [
    ...(options.preview ? ["-n"] : []),
    ...(options.force ? ["-f"] : []),
    ...(options.metadataOnly ? ["-k"] : []),
    ...paths,
  ];
};
export function clientName(value: string): string {
  if (!value || value.startsWith("-") || /[\s@#%*/\\:]/u.test(value))
    throw new Error("Enter a workspace name without spaces, wildcards or path separators");
  return value;
}

function streamName(value: string): string {
  if (!value.startsWith("//") || /[\r\n@#%*]/.test(value))
    throw new Error("Enter a stream name such as //streams/main");
  return value;
}

/**
 * A client form as `client -o` returns it. `fields` keeps the record exactly
 * as sent so a save round-trips fields this client does not model; `strict`
 * checks it against the observed `ClientSpecSchema` first.
 */
export function readWorkspace(record: TaggedRecord, strict = false): WorkspaceSpec {
  if (!record.Client || record.Root === undefined)
    throw new Error("Perforce did not return a client form");
  const form = parse(ClientSpecSchema, record, { strict });
  return Object.freeze({
    name: form.Client,
    root: form.Root,
    options: record.Options ?? "",
    lineEnd: form.LineEnd,
    view: Object.freeze(form.View.map((line) => line.View)),
    altRoots: Object.freeze(form.AltRoots.map((line) => line.AltRoots)),
    ...(form.Stream ? { stream: form.Stream } : {}),
    fields: Object.freeze(record),
  });
}

export async function clientFields(p4: P4): Promise<readonly ClientField[]> {
  const { records } = await p4.run("spec", ["-o", "client"]);
  if (!records[0]) throw new Error("Perforce did not return the client schema");
  const spec = parse(SpecDefinitionSchema, records[0], { strict: p4.strictSchemas });
  const choices = new Map<string, string[]>();
  for (const { Values: value } of spec.Values) {
    const [name, set = ""] = value.split(" ");
    if (name) choices.set(name, set.split(/[,/]/));
  }
  const fields = spec.Fields.map(({ Fields: line }) => {
    const [, name, type, , flags] = line.split(/\s+/);
    if (!name || !type) throw new Error("Invalid Perforce client schema");
    return {
      name,
      type,
      required: flags === "required" || flags === "key",
      values: choices.get(name) ?? [],
    };
  });
  if (
    !fields.some((item) => item.name === "Client") ||
    !fields.some((item) => item.name === "Root")
  )
    throw new Error("Perforce client schema does not define Client and Root");
  return fields;
}

export async function workspaceSpec(
  p4: P4,
  name: string,
  template?: string,
): Promise<WorkspaceSpec> {
  const args = ["-o", ...(template ? ["-t", clientName(template)] : []), clientName(name)];
  const { records } = await p4.run("client", args);
  if (!records[0]) throw new Error(`Perforce did not return a form for ${name}`);
  return readWorkspace(records[0], p4.strictSchemas);
}

export async function saveWorkspace(
  p4: P4,
  draft: WorkspaceDraft,
  basis: WorkspaceSpec,
  definitions?: readonly ClientField[],
): Promise<void> {
  const schemaFields = definitions ?? (await clientFields(p4));
  const fields = new Map(schemaFields.map((field) => [field.name, field]));
  if (clientName(draft.name) !== basis.name)
    throw new Error("The workspace name cannot be changed in this form");
  if (draft.stream) streamName(draft.stream);
  const form: TaggedRecord = {};
  for (const [key, value] of Object.entries(basis.fields)) {
    const name = key.replace(/\d+$/, "");
    if (!fields.has(name) || ["Update", "Access"].includes(name)) continue;
    if (name === "StreamAtChange" && draft.stream !== basis.stream) continue;
    if (name === "Description" && draft.description !== undefined) continue;
    if (rawBytes(basis.fields as TaggedRecord, key))
      throw new Error(
        `The server returned non-UTF-8 bytes in ${name}; use stock p4 to preserve this form`,
      );
    if (["View", "AltRoots", "Stream"].includes(name)) continue;
    form[key] = value;
  }
  Object.assign(form, {
    Client: draft.name,
    Root: draft.root,
    Options: draft.options,
    LineEnd: draft.lineEnd,
  });
  if (draft.description !== undefined) form.Description = draft.description;
  if (draft.stream) form.Stream = draft.stream;
  else
    draft.view.forEach((line, i) => {
      if (line.trim()) form[`View${i}`] = line;
    });
  (draft.altRoots ?? basis.altRoots).forEach((line, i) => {
    if (line.trim()) form[`AltRoots${i}`] = line;
  });
  for (const key of ["Root", "LineEnd"] as const) {
    const field = fields.get(key);
    if (field?.required && !form[key]) throw new Error(`${key} is required by this server`);
    if (field?.values.length && !field.values.includes(form[key]!))
      throw new Error(`${key} must be one of: ${field.values.join(", ")}`);
  }
  if (!draft.stream && !draft.view.some((line) => line.trim()))
    throw new Error("A classic workspace needs at least one view mapping");
  for (const value of [
    draft.root,
    draft.options,
    draft.lineEnd,
    ...(draft.altRoots ?? basis.altRoots),
    ...draft.view,
  ]) {
    if (/[\r\n\0]/.test(value)) throw new Error("Workspace fields must have one value per line");
  }
  await p4.run("client", ["-i"], { input: form });
}

export async function deleteWorkspace(p4: P4, name: string): Promise<void> {
  await p4.run("client", ["-d", clientName(name)]);
}

export async function* syncEvents(
  p4: P4,
  paths: readonly CommandArg[],
  options: SyncOptions = {},
): AsyncGenerator<SyncEvent> {
  // Use P4.outputs so the default scoped cancellation signal still applies.
  for await (const output of p4.outputs("sync", syncArgs(paths, options), options)) {
    if (output.kind === "stat") {
      const depotBytes = rawBytes(output.record, "depotFile");
      const clientBytes = rawBytes(output.record, "clientFile");
      yield {
        kind: "file",
        file: parse(SyncSchema, output.record, { strict: p4.strictSchemas }),
        ...(depotBytes ? { depotBytes } : {}),
        ...(clientBytes ? { clientBytes } : {}),
      };
    } else if (output.kind === "message") {
      const { kind: _kind, ...message } = output;
      const path = /^Can(?:not|'t) clobber writable file ([\s\S]+)$/i.exec(message.text)?.[1];
      yield { kind: "notice", message, ...(path ? { path, reason: "clobber" } : {}) };
    }
  }
}

export interface Mapping {
  depotFile: string;
  clientFile: string;
  path: string;
  /** The record comes from an exclusion (`-//...`) line of the view. */
  excluded: boolean;
  raw: TaggedRecord;
}
export async function where(p4: P4, paths: readonly CommandArg[]): Promise<Mapping[]> {
  return (await p4.run("where", paths)).records.map((raw) => {
    const row = parse(WhereSchema, raw, { strict: p4.strictSchemas });
    return {
      depotFile: row.depotFile,
      clientFile: row.clientFile,
      path: row.path,
      excluded: row.unmap,
      raw,
    };
  });
}
export interface HaveFile {
  depotFile: string;
  clientFile: string;
  path: string;
  rev: number;
  syncTime: Date;
  raw: TaggedRecord;
}
export async function have(p4: P4, paths: readonly CommandArg[] = []): Promise<HaveFile[]> {
  return (await p4.run("have", paths)).records.map((raw) => {
    const row = parse(HaveSchema, raw, { strict: p4.strictSchemas });
    return {
      depotFile: row.depotFile,
      clientFile: row.clientFile,
      path: row.path,
      rev: row.haveRev,
      syncTime: row.syncTime,
      raw,
    };
  });
}
export async function dirs(
  p4: P4,
  paths: readonly CommandArg[],
): Promise<{ dir: string; raw: TaggedRecord }[]> {
  return (await p4.run("dirs", paths)).records.map((raw) => ({
    dir: parse(DirsSchema, raw, { strict: p4.strictSchemas }).dir,
    raw,
  }));
}
export interface StreamSummary {
  path: string;
  name: string;
  type: string;
  /** Absent for a mainline, which the server reports as `Parent none`. */
  parent?: string;
  record: StreamRecord;
  raw: TaggedRecord;
}
export async function streams(
  p4: P4,
  { path, max }: { path?: string; max?: number } = {},
): Promise<StreamSummary[]> {
  return (
    await p4.run("streams", [...(max ? ["-m", String(max)] : []), ...(path ? [path] : [])])
  ).records.map((raw) => {
    const record = parse(StreamSchema, raw, { strict: p4.strictSchemas });
    return {
      path: record.Stream,
      name: record.Name,
      type: record.Type,
      ...(record.Parent !== "none" ? { parent: record.Parent } : {}),
      record,
      raw,
    };
  });
}

export interface SwitchStreamOptions {
  /** The workspace to switch; the connection's own by default. */
  client?: string;
  /** Switch although the workspace has open files (`-f`). They stay open. */
  force?: boolean;
  /** Then sync the workspace, which the switch alone does not do. */
  sync?: boolean;
  signal?: AbortSignal;
}
/**
 * `p4 client -s -S`: points an existing stream workspace at another stream.
 * Returns the files that `sync` changed.
 */
export async function switchStream(
  p4: P4,
  stream: string,
  { client, force, sync, signal }: SwitchStreamOptions = {},
): Promise<SyncedFile[]> {
  const run = signal ? { signal } : {};
  const name = client === undefined ? [] : [clientName(client)];
  await p4.run("client", ["-s", ...(force ? ["-f"] : []), "-S", streamName(stream), ...name], run);
  if (!sync) return [];
  return (client === undefined ? p4 : p4.with({ client })).sync([], run);
}
