// Typed commands over any Transport.
import {
  ChangeSchema,
  ChangeSpecSchema,
  ClientSpecSchema,
  ClientSummarySchema,
  DescribeSchema,
  FstatSchema,
  InfoSchema,
  OpenedSchema,
  OpenResultSchema,
  PrintSchema,
  SyncSchema,
  FilesSchema,
  type DepotFile,
  type Change,
  type ChangeDescription,
  type ChangeSpec,
  type ClientSpec,
  type ClientSummary,
  type FileStat,
  type Info,
  type OpenedFile,
  type OpenResult,
  type PrintedFile,
  type SyncedFile,
} from "./records.ts";
import { syncArgs, type SyncOptions } from "./workspaces.ts";
import { parse, type Infer, type Schema } from "./schema.ts";
import {
  Severity,
  collect,
  type ConnectionSettings,
  type CommandArg,
  type Output,
  type RunOptions,
  type TaggedRecord,
  type Transport,
} from "./transport.ts";

export interface P4Message {
  severity: number;
  generic: number;
  text: string;
  id?: number;
  /** Every part's unique code when a P4API error has more than one part. */
  ids?: readonly number[];
}

/** A command the server (or the client library) reported as failed. */
export class P4CommandError extends Error {
  constructor(
    readonly command: string,
    readonly args: readonly CommandArg[],
    readonly messages: P4Message[],
  ) {
    super(`p4 ${command}: ${messages.map((message) => message.text).join("; ")}`);
    this.name = "P4CommandError";
  }
}

/** The content was larger than the caller allowed; the command was cancelled. */
export class P4SizeLimitError extends Error {
  constructor(
    readonly path: string,
    readonly maxBytes: number,
  ) {
    super(`${path} is larger than the limit of ${maxBytes} bytes`);
    this.name = "P4SizeLimitError";
  }
}

export interface PrintOptions extends RunOptions {
  /**
   * The most bytes of content to accept, of all files together. Above it the command is
   * cancelled while it downloads and a `P4SizeLimitError` is thrown, so no more is in memory.
   */
  maxBytes?: number;
}

/**
 * Options of the typed streams. A failure (severity 3 or more) for one item,
 * such as a file that cannot be clobbered during a sync, does not end the
 * stream. With `onFailure` each failure is handed over as it arrives and the
 * stream completes normally; without it the stream yields every record and then
 * throws one `P4CommandError` carrying all failures.
 */
export interface StreamOptions extends RunOptions {
  onFailure?: (message: P4Message) => void;
}

export interface CommandResult {
  records: TaggedRecord[];
  info: string[];
  /** Severity-2 messages such as "File(s) up-to-date."; not failures. */
  warnings: P4Message[];
  outputs: Output[];
}

export interface P4Options {
  /** Fail on fields the schemas do not declare. For tests against a pinned server. */
  strict?: boolean;
}

type ChangeStatus = "pending" | "submitted" | "shelved";

export class P4 {
  constructor(
    readonly transport: Transport,
    private readonly options: P4Options = {},
    private readonly signal?: AbortSignal,
  ) {}

  /** The same client bound to another workspace, user or server. */
  with(settings: ConnectionSettings): P4 {
    return new P4(this.transport.with(settings), this.options, this.signal);
  }

  withSignal(signal: AbortSignal): P4 {
    return new P4(this.transport, this.options, signal);
  }

  private runOptions(options?: RunOptions): RunOptions | undefined {
    if (!this.signal) return options;
    return {
      ...options,
      signal: options?.signal ? AbortSignal.any([this.signal, options.signal]) : this.signal,
    };
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  outputs(
    command: string,
    args: readonly CommandArg[] = [],
    options?: RunOptions,
  ): AsyncIterable<Output> {
    return this.transport.run(command, args, this.runOptions(options));
  }

  /** Escape hatch: run any command and get its raw outputs, failures thrown. */
  async run(
    command: string,
    args: readonly CommandArg[] = [],
    options?: RunOptions,
  ): Promise<CommandResult> {
    const outputs = await collect(this.transport.run(command, args, this.runOptions(options)));
    const result: CommandResult = { records: [], info: [], warnings: [], outputs };
    const failures: P4Message[] = [];
    for (const output of outputs) {
      if (output.kind === "stat") result.records.push(output.record);
      else if (output.kind === "info") result.info.push(output.text);
      else if (output.kind === "message") {
        const { kind: _kind, ...message } = output;
        if (message.severity >= Severity.Failed) failures.push(message);
        else if (message.severity === Severity.Warning) result.warnings.push(message);
        else result.info.push(message.text);
      }
    }
    if (failures.length > 0) throw new P4CommandError(command, args, failures);
    return result;
  }

  private async query<S extends Schema<any, any>>(
    definition: S,
    command: string,
    args: CommandArg[],
  ): Promise<Infer<S>[]> {
    const { records } = await this.run(command, args);
    return records.map((record) => parse(definition, record, this.options));
  }

  private async *stream<S extends Schema<any, any>>(
    definition: S,
    command: string,
    args: CommandArg[],
    options: StreamOptions = {},
  ): AsyncGenerator<Infer<S>> {
    const { onFailure, ...run } = options;
    const failures: P4Message[] = [];
    for await (const output of this.transport.run(command, args, this.runOptions(run))) {
      if (output.kind === "stat") yield parse(definition, output.record, this.options);
      else if (output.kind === "message" && output.severity >= Severity.Failed) {
        const { kind: _kind, ...message } = output;
        if (onFailure) onFailure(message);
        else failures.push(message);
      }
    }
    if (failures.length) throw new P4CommandError(command, args, failures);
  }

  /**
   * For commands that name exactly one thing. The server reports "no such
   * changelist" and similar as warnings (severity 2), not failures, so an empty
   * result is turned into an error carrying those warnings.
   */
  private async one<S extends Schema<any, any>>(
    definition: S,
    command: string,
    args: string[],
  ): Promise<Infer<S>> {
    const { records, warnings } = await this.run(command, args);
    if (!records[0]) {
      throw new P4CommandError(
        command,
        args,
        warnings.length ? warnings : [{ severity: 3, generic: 0, text: "no record returned" }],
      );
    }
    return parse(definition, records[0], this.options);
  }

  info(): Promise<Info> {
    return this.one(InfoSchema, "info", []);
  }

  clients(
    filter: {
      user?: string;
      max?: number;
      nameFilter?: string;
      stream?: string;
      caseInsensitive?: boolean;
    } = {},
  ): Promise<ClientSummary[]> {
    const args: string[] = [];
    if (filter.user) args.push("-u", filter.user);
    if (filter.nameFilter) args.push(filter.caseInsensitive ? "-E" : "-e", filter.nameFilter);
    if (filter.stream) args.push("-S", filter.stream);
    if (filter.max) args.push("-m", String(filter.max));
    return this.query(ClientSummarySchema, "clients", args);
  }

  clientSpec(name?: string): Promise<ClientSpec> {
    return this.one(ClientSpecSchema, "client", name ? ["-o", name] : ["-o"]);
  }

  changes(
    filter: {
      status?: ChangeStatus;
      user?: string;
      client?: string;
      max?: number;
      path?: CommandArg;
      longDescriptions?: boolean;
    } = {},
  ): Promise<Change[]> {
    return collect(this.changesStream(filter));
  }

  changesStream(
    filter: {
      status?: ChangeStatus;
      user?: string;
      client?: string;
      max?: number;
      path?: CommandArg;
      longDescriptions?: boolean;
    } = {},
    options?: StreamOptions,
  ): AsyncIterable<Change> {
    const args: CommandArg[] = [filter.longDescriptions === false ? "-L" : "-l"];
    if (filter.status) args.push("-s", filter.status);
    if (filter.user) args.push("-u", filter.user);
    if (filter.client) args.push("-c", filter.client);
    if (filter.max) args.push("-m", String(filter.max));
    if (filter.path) args.push(filter.path);
    return this.stream(ChangeSchema, "changes", args, options);
  }

  /** Files and metadata of a change. `shelved` lists the shelved files of a pending change. */
  describe(change: number, options: { shelved?: boolean } = {}): Promise<ChangeDescription> {
    const args = ["-s"];
    if (options.shelved) args.push("-S");
    args.push(String(change));
    return this.one(DescribeSchema, "describe", args);
  }

  opened(
    filter: {
      change?: number | "default";
      allClients?: boolean;
      user?: string;
      paths?: string[];
    } = {},
  ): Promise<OpenedFile[]> {
    const args: string[] = [];
    if (filter.allClients) args.push("-a");
    if (filter.change !== undefined) args.push("-c", String(filter.change));
    if (filter.user) args.push("-u", filter.user);
    return this.query(OpenedSchema, "opened", [...args, ...(filter.paths ?? [])]);
  }

  get strictSchemas(): boolean {
    return this.options.strict ?? false;
  }

  async openedRecords(args: readonly CommandArg[]): Promise<TaggedRecord[]> {
    return (await this.run("opened", args)).records;
  }

  /** `otherOpen` is the count of other users' opens; the opens themselves are in `others`. */
  fstat(paths: CommandArg[], options: { sizes?: boolean } = {}): Promise<FileStat[]> {
    return this.query(FstatSchema, "fstat", [...(options.sizes ? ["-Ol"] : []), ...paths]);
  }

  /**
   * `preview` reports what a sync would do without transferring files. This holds every record in
   * memory; for very many files use `syncStream` with `onFailure`, `syncEvents` or `syncQuiet`.
   */
  async sync(paths: string[] = [], options: SyncOptions = {}): Promise<SyncedFile[]> {
    return collect(this.syncStream(paths, options));
  }

  fstatStream(
    paths: string[],
    options: StreamOptions & { sizes?: boolean } = {},
  ): AsyncIterable<FileStat> {
    const { sizes, ...stream } = options;
    return this.stream(FstatSchema, "fstat", [...(sizes ? ["-Ol"] : []), ...paths], stream);
  }

  syncStream(
    paths: string[] = [],
    options: SyncOptions & StreamOptions = {},
  ): AsyncIterable<SyncedFile> {
    const {
      preview: _preview,
      force: _force,
      metadataOnly: _metadataOnly,
      populate: _populate,
      parallel: _parallel,
      ...stream
    } = options;
    return this.stream(SyncSchema, "sync", syncArgs(paths, options) as string[], stream);
  }

  filesStream(paths: string[], options?: StreamOptions): AsyncIterable<DepotFile> {
    return this.stream(FilesSchema, "files", paths, options);
  }

  files(paths: string[], options?: RunOptions): Promise<DepotFile[]> {
    return collect(this.filesStream(paths, options));
  }

  /** Content of file revisions, e.g. `//depot/a.txt#have`, `//depot/a.txt@=1234` (shelved). */
  async print(
    paths: string[],
    { maxBytes = Infinity, ...options }: PrintOptions = {},
  ): Promise<PrintedFile[]> {
    const failures: P4Message[] = [];
    let size = 0;
    const files: PrintedFile[] = [];
    let chunks: Uint8Array[] = [];
    const finish = () => {
      const file = files.at(-1);
      if (!file) return;
      const content = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        content.set(chunk, offset);
        offset += chunk.length;
      }
      file.content = content;
      chunks = [];
    };
    for await (const output of this.outputs("print", paths, options)) {
      if (output.kind === "stat") {
        finish();
        files.push({
          ...parse(PrintSchema, output.record, this.options),
          content: new Uint8Array(0),
        });
      } else if (output.kind === "text" || output.kind === "binary") {
        size += output.data.length;
        if (size > maxBytes)
          throw new P4SizeLimitError(files.at(-1)?.depotFile ?? paths.join(" "), maxBytes);
        chunks.push(output.data);
      } else if (output.kind === "message" && output.severity >= Severity.Failed) {
        const { kind: _kind, ...message } = output;
        failures.push(message);
      }
    }
    if (failures.length > 0) throw new P4CommandError("print", paths, failures);
    finish();
    return files;
  }

  edit(paths: string[], options: { change?: number } = {}): Promise<OpenResult[]> {
    return this.query(OpenResultSchema, "edit", [
      ...(options.change ? ["-c", String(options.change)] : []),
      ...paths,
    ]);
  }

  revert(
    paths: string[],
    options: { change?: number; unchangedOnly?: boolean } = {},
  ): Promise<OpenResult[]> {
    const args: string[] = [];
    if (options.unchangedOnly) args.push("-a");
    if (options.change) args.push("-c", String(options.change));
    return this.query(OpenResultSchema, "revert", [...args, ...paths]);
  }

  changeSpec(change?: number): Promise<ChangeSpec> {
    return this.one(ChangeSpecSchema, "change", change ? ["-o", String(change)] : ["-o"]);
  }

  /** Creates an empty numbered pending change and returns its number. */
  async createChange(
    description: string,
    { excludeJobs = false }: { excludeJobs?: boolean } = {},
  ): Promise<number> {
    const { records } = await this.run("change", ["-o"]);
    const form: TaggedRecord = Object.create(null);
    for (const [key, value] of Object.entries(records[0] ?? {})) {
      if (!/^Files\d+$/.test(key) && !(excludeJobs && /^Jobs(?:Status)?\d*$/.test(key)))
        form[key] = value;
    }
    form.Description = description;
    const { info } = await this.run("change", ["-i"], { input: form });
    const match = /Change (\d+) created/.exec(info.join("\n"));
    if (!match)
      throw new P4CommandError(
        "change",
        ["-i"],
        [{ severity: 3, generic: 0, text: `unexpected reply: ${info.join(" ")}` }],
      );
    return Number(match[1]);
  }

  /** Submits a numbered pending change; returns the submitted change number. */
  async submit(change: number): Promise<number> {
    const { records } = await this.run("submit", ["-c", String(change)]);
    const submitted = records.find((record) => record.submittedChange)?.submittedChange;
    if (!submitted)
      throw new P4CommandError(
        "submit",
        [String(change)],
        [{ severity: 3, generic: 0, text: "no submittedChange in reply" }],
      );
    return Number(submitted);
  }
}
