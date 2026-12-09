import { P4CommandError, type P4, type P4Message } from "./client.ts";
import {
  changeArg,
  fileArgument,
  fileIdentity,
  type ChangeNumber,
  type FileIdentity,
} from "./changelists.ts";
import { Severity, type Output, type RunOptions, type TaggedRecord } from "./transport.ts";

export type UnchangedPolicy = "submit" | "revert" | "leave";
export type SubmitTarget =
  | { kind: "numbered"; change: number }
  | { kind: "shelf"; change: number }
  | { kind: "default"; description: string; files?: readonly FileIdentity[] };
export interface SubmitOptions {
  unchanged: UnchangedPolicy;
  reopen: boolean;
}
export type SubmitIssue =
  | "out-of-date"
  | "needs-resolve"
  | "locked"
  | "trigger"
  | "description"
  | "nothing"
  | "unknown";
export type SubmitEvent =
  | { kind: "locked"; change: number; count: number; raw: Readonly<TaggedRecord> }
  | { kind: "file"; file: FileIdentity; raw: Readonly<TaggedRecord> }
  | { kind: "submitted"; change: number; raw: Readonly<TaggedRecord> }
  | { kind: "diagnostic"; message: P4Message; issue: SubmitIssue }
  | Exclude<Output, { kind: "stat" } | { kind: "message" }>
  | { kind: "tagged"; raw: Readonly<TaggedRecord> };

/**
 * Message unique codes of a refused submit, observed on p4d 2026.1/3141402
 * through the P4API session host (libp4x reports every part of a multi-part
 * error; Fmt prints the parts in reverse GetId order). The generic wrapper
 * "Submit failed -- fix problems above then use 'p4 submit -c N'." is 7210 and
 * comes first in every failure below, so it never decides the category.
 */
const submitIds: readonly (readonly [SubmitIssue, readonly number[]])[] = [
  // 7213 "Out of date files must be resolved or reverted."
  ["out-of-date", [7213]],
  // 7212 "Merges still pending -- use 'resolve' to merge files."
  ["needs-resolve", [7212]],
  // 7211 "File(s) couldn't be locked." (arrives with 7214; locked wins)
  ["locked", [7211]],
  // 7216 "Submit validation failed -- fix problems then use 'p4 submit -c N'."
  // 7215 "'name' validation failed: <trigger output>" (change-submit,
  // change-content; change-commit sends 7215 alone, after the commit)
  ["trigger", [7216, 7215]],
  // 6206 "Change description missing.  You must enter one." (from `change -i`,
  // with 7491 "Error in change specification." and 4147 "Error detected at line")
  ["description", [6206]],
  // 7214 "No files to submit."; 7218 "No files to submit from the default changelist."
  ["nothing", [7214, 7218]],
];
/** The CLI reports no ids: the same server texts, observed on the same build. */
const submitTexts: readonly (readonly [SubmitIssue, RegExp])[] = [
  ["out-of-date", /out of date files must be resolved/i],
  ["needs-resolve", /merges still pending/i],
  ["locked", /couldn't be locked/i],
  ["trigger", /validation failed/i],
  ["description", /change description missing/i],
  ["nothing", /no files to submit/i],
];

export function classifySubmit(message: P4Message): SubmitIssue {
  const ids = message.ids ?? (message.id !== undefined ? [message.id] : []);
  if (ids.length) {
    for (const [issue, known] of submitIds) if (known.some((id) => ids.includes(id))) return issue;
    return "unknown";
  }
  for (const [issue, pattern] of submitTexts) if (pattern.test(message.text)) return issue;
  return "unknown";
}

export async function* submitEvents(
  p4: P4,
  target: SubmitTarget,
  options: SubmitOptions = { unchanged: "submit", reopen: false },
  run?: RunOptions,
): AsyncGenerator<SubmitEvent> {
  if (!["submit", "revert", "leave"].includes(options.unchanged))
    throw new Error("Invalid submit option");
  const args =
    target.kind === "shelf"
      ? ["-e", changeArg(target.change)]
      : [
          "-f",
          options.unchanged + "unchanged" + (options.reopen ? "+reopen" : ""),
          ...(target.kind === "numbered"
            ? ["-c", changeArg(target.change)]
            : [
                "-Sx",
                "-d",
                target.description,
                ...(target.files ?? []).map((file) => fileArgument(checkedFile(file))),
              ]),
        ];
  for await (const event of p4.outputs("submit", args, {
    ...run,
    progress: true,
  })) {
    if (event.kind === "message") {
      const { kind: _, ...message } = event;
      yield { kind: "diagnostic", message, issue: classifySubmit(message) };
    } else if (event.kind === "stat") {
      const raw = Object.freeze(event.record);
      if (raw.submittedChange && +raw.submittedChange > 0)
        yield { kind: "submitted", change: +raw.submittedChange, raw };
      else if (raw.locked !== undefined && raw.change && +raw.change > 0)
        yield { kind: "locked", change: +raw.change, count: Number(raw.locked), raw };
      else if (raw.depotFile) yield { kind: "file", file: fileIdentity(event.record), raw };
      else yield { kind: "tagged", raw };
    } else yield event;
  }
}

export function checkedFile(file: FileIdentity) {
  if (!file.path.startsWith("//") || /[*#@\r\n\0]|\.\.\./.test(file.path))
    throw new Error("Use exact depot file paths");
  return file;
}

export type ResolveMode = "safe" | "merge" | "yours" | "theirs" | "manual";
export interface ResolveCandidate {
  readonly local: FileIdentity;
  readonly from: FileIdentity;
  readonly base?: FileIdentity;
  readonly baseRev: string;
  readonly fromRev: string;
  readonly endRev: string;
  readonly type: string;
  readonly contentType: string;
  readonly shelf?: number;
  readonly raw: Readonly<TaggedRecord>;
}
export async function previewResolves(
  p4: P4,
  change: ChangeNumber,
  files: readonly FileIdentity[] = [],
): Promise<readonly ResolveCandidate[]> {
  const { records } = await p4.run("resolve", [
    "-n",
    "-o",
    "-c",
    changeArg(change),
    ...files.map((file) => fileArgument(checkedFile(file))),
  ]);
  return records.flatMap((raw) => {
    if (!raw.clientFile && !raw.fromFile && !raw.resolveType) return [];
    return [
      {
        local: fileIdentity(raw, "clientFile"),
        from: fileIdentity(raw, "fromFile"),
        ...(raw.baseFile ? { base: fileIdentity(raw, "baseFile") } : {}),
        baseRev: raw.baseRev ?? "",
        fromRev: raw.startFromRev ?? "",
        endRev: raw.endFromRev ?? "",
        type: raw.resolveType ?? "unknown",
        contentType: raw.contentResolveType ?? "",
        ...(raw.shelvedChange ? { shelf: +raw.shelvedChange } : {}),
        raw: Object.freeze(raw),
      },
    ];
  });
}
const flags = { safe: "-as", merge: "-am", yours: "-ay", theirs: "-at" } as const;
export function resolveEvents(
  p4: P4,
  change: ChangeNumber,
  mode: ResolveMode,
  files: readonly FileIdentity[],
  options?: RunOptions,
): AsyncIterable<Output> {
  if (!files.length) throw new Error("Choose exact files to resolve");
  if (mode === "manual" && (!options?.onMerge || p4.transport.kind !== "p4api-sidecar"))
    throw new Error("Manual merge requires the native session host");
  return p4.outputs(
    "resolve",
    [
      ...(mode === "manual" ? [] : [flags[mode]]),
      "-c",
      changeArg(change),
      ...files.map((file) => fileArgument(checkedFile(file))),
    ],
    options,
  );
}
export async function resolved(p4: P4, files: readonly FileIdentity[]) {
  if (!files.length) return [];
  return (
    await p4.run(
      "resolved",
      files.map((file) => fileArgument(checkedFile(file))),
    )
  ).records;
}

export async function assertNoOpenStreamSpec(p4: P4, change: ChangeNumber) {
  // No stream-spec submits in the file checklist: check in the exact changelist.
  const args = ["-So", "-c", changeArg(change)];
  const { records, info } = await p4.run("opened", args);
  if (
    records.length ||
    info.some((line) => /stream spec.*opened|opened.*stream spec/i.test(line))
  ) {
    throw new P4CommandError("opened", args, [
      {
        severity: Severity.Failed,
        generic: 0,
        text: "This changelist contains an open stream spec. Use stock p4 to submit the stream spec.",
      },
    ]);
  }
}
