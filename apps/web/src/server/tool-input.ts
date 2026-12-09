import type { ToolAction, ToolInput } from "../shared/api.ts";
import { boundedTool } from "../shared/envelope.ts";
import * as v from "./validate.ts";

/** A validated tool request: the action and an input of exactly that action's type. */
export type ToolCall = { [A in ToolAction]: { action: A; input: ToolInput<A> } }[ToolAction];
type Input = Record<string, unknown>;

/** Fails unless every field present is one of `allowed`. */
function only(data: Input, allowed: readonly string[]) {
  if (Object.keys(data).some((key) => !allowed.includes(key)))
    throw new Error("Unexpected tool field");
}
function text(data: Input, key: string, max: number): string | undefined {
  const value = data[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || value.includes("\0"))
    throw new Error(`Invalid ${key}`);
  return value;
}
function flag(data: Input, key: string): boolean | undefined {
  const value = data[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`Invalid ${key}`);
  return value;
}
function choice<T extends string>(value: unknown, valid: readonly T[]): T {
  if (!valid.includes(value as T)) throw new Error("Unsupported tool selection");
  return value as T;
}
const handle = (data: Input, key: string) =>
  data[key] === undefined ? undefined : v.handle(data[key]);
const handles = (data: Input, key: string, max = 96): string[] | undefined => {
  const value = data[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max) throw new Error("Too many selections");
  return [...new Set(value.map(v.handle))];
};
/** One line of text: no line breaks, at most `max` units. */
function line(data: Input, key: string, max: number): string | undefined {
  const value = text(data, key, max);
  if (value !== undefined && /[\r\n]/.test(value)) throw new Error(`Invalid ${key}`);
  return value;
}
const offset = (data: Input) =>
  data.offset === undefined ? {} : { offset: v.integer(data.offset) };
/** Drops absent optional fields, so a parsed input has only what was sent. */
type Defined<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};
function defined<T extends object>(value: T): Defined<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as Defined<T>;
}

type Parsers = { [A in ToolAction]: (data: Input) => ToolInput<A> };
const parsers: Parsers = {
  "workspace-info": (d) => (only(d, []), {}),
  "workspace-folder": (d) => (only(d, []), {}),
  streams: (d) => (only(d, ["offset"]), offset(d)),
  "workspace-plan": (d) => {
    only(d, [
      "action",
      "name",
      "root",
      "view",
      "description",
      "stream",
      "template",
      "options",
      "lineEnd",
      "altRoots",
    ]);
    return defined({
      action: choice(d.action, ["create", "edit", "delete"] as const),
      name: text(d, "name", 128),
      root: handle(d, "root"),
      view: text(d, "view", 32768),
      description: text(d, "description", 4096),
      stream: handle(d, "stream"),
      template: text(d, "template", 128),
      options: line(d, "options", 256),
      lineEnd: line(d, "lineEnd", 32),
      altRoots: handles(d, "altRoots", 2),
    });
  },
  "sync-plan": (d) => {
    only(d, ["mode", "file", "revision"]);
    return defined({
      mode: choice(d.mode, ["normal", "force", "metadata"] as const),
      file: handle(d, "file"),
      revision: line(d, "revision", 16),
    });
  },
  changes: (d) => {
    only(d, ["scope", "offset", "filter", "max"]);
    return defined({
      scope: choice(d.scope, ["workspace", "mine", "shared"] as const),
      filter: line(d, "filter", 1024),
      max: d.max === undefined ? undefined : v.integer(d.max, 5000),
      ...offset(d),
    });
  },
  opened: (d) => {
    only(d, ["change", "shelf", "offset"]);
    return defined({ change: v.handle(d.change), shelf: flag(d, "shelf"), ...offset(d) });
  },
  "change-plan": (d) => {
    only(d, ["action", "change", "target", "files", "description", "all", "changes", "type"]);
    return defined({
      action: choice(d.action, [
        "create",
        "edit",
        "delete",
        "move",
        "shelve",
        "unshelve",
        "delete-shelf",
        "revert",
        "revert-unchanged",
        "lock",
        "unlock",
        "type",
      ] as const),
      change: handle(d, "change"),
      target: handle(d, "target"),
      files: handles(d, "files"),
      description: text(d, "description", 4096),
      all: flag(d, "all"),
      changes: handles(d, "changes"),
      type: line(d, "type", 96),
    });
  },
  browse: (d) => {
    only(d, ["view", "folder", "offset", "filter"]);
    return defined({
      view: choice(d.view, ["depot", "workspace"] as const),
      folder: handle(d, "folder"),
      filter: line(d, "filter", 256),
      ...offset(d),
    });
  },
  "file-plan": (d) => {
    only(d, ["action", "file", "target", "name", "type", "folder"]);
    return defined({
      action: choice(d.action, [
        "add",
        "edit",
        "delete",
        "move",
        "revert",
        "lock",
        "unlock",
      ] as const),
      file: v.handle(d.file),
      target: handle(d, "target"),
      name: text(d, "name", 128),
      type: text(d, "type", 96),
      folder: handle(d, "folder"),
    });
  },
  scan: (d) => {
    only(d, ["mode", "folder", "only"]);
    return defined({
      mode: choice(d.mode, ["reconcile", "clean"] as const),
      folder: handle(d, "folder"),
      only: d.only === undefined ? undefined : choice(d.only, ["add", "edit", "delete"] as const),
    });
  },
  candidates: (d) => (only(d, ["offset"]), offset(d)),
  "scan-plan": (d) => {
    only(d, ["files", "target", "all"]);
    return defined({
      files: handles(d, "files") ?? [],
      target: handle(d, "target"),
      all: flag(d, "all"),
    });
  },
  "submit-plan": (d) => {
    only(d, ["change", "inventory", "shelf", "files", "description", "unchanged", "reopen"]);
    if ((d.change === undefined) === (d.inventory === undefined))
      throw new Error("Name a changelist or a submit inventory");
    return defined({
      change: handle(d, "change"),
      inventory: handle(d, "inventory"),
      shelf: flag(d, "shelf"),
      files: handles(d, "files"),
      description: text(d, "description", 4096),
      unchanged:
        d.unchanged === undefined
          ? undefined
          : choice(d.unchanged, ["submit", "revert", "leave"] as const),
      reopen: flag(d, "reopen"),
    });
  },
  resolve: (d) => {
    only(d, ["change", "target", "offset"]);
    if ((d.change === undefined) === (d.target === undefined))
      throw new Error("Name a changelist or a target");
    return defined({ change: handle(d, "change"), target: handle(d, "target"), ...offset(d) });
  },
  "resolve-plan": (d) => {
    only(d, ["mode", "files", "preview"]);
    return defined({
      mode: choice(d.mode, ["safe", "merge", "yours", "theirs", "manual"] as const),
      files: handles(d, "files") ?? [],
      preview: handle(d, "preview"),
    });
  },
  "file-integration": (d) => {
    only(d, ["action", "file"]);
    return {
      action: choice(d.action, ["editor", "reveal"] as const),
      file: v.handle(d.file),
    };
  },
  image: (d) => (only(d, ["file"]), { file: v.handle(d.file) }),
  history: (d) => {
    only(d, ["file", "offset", "path", "user", "from", "to"]);
    return defined({
      file: handle(d, "file"),
      path: line(d, "path", 1024),
      user: line(d, "user", 128),
      from: line(d, "from", 16),
      to: line(d, "to", 16),
      ...offset(d),
    });
  },
  "history-compare": (d) => (
    only(d, ["before", "after"]),
    { before: v.handle(d.before), after: v.handle(d.after) }
  ),
  "history-open": (d) => (only(d, ["id"]), { id: v.handle(d.id) }),
  preview: (d) => (only(d, ["id", "offset"]), { id: v.handle(d.id), ...offset(d) }),
  "submit-review": (d) => (only(d, ["id"]), { id: v.handle(d.id) }),
  apply: (d) => (only(d, ["id"]), { id: v.handle(d.id) }),
  "workspace-template": (d) => {
    only(d, ["name", "template"]);
    const name = text(d, "name", 128);
    if (!name) throw new Error("Invalid name");
    return defined({ name, template: text(d, "template", 128) });
  },
  "change-info": (d) => (only(d, ["change"]), { change: v.handle(d.change) }),
  "change-review": (d) => (
    only(d, ["change", "shelf"]),
    defined({ change: v.handle(d.change), shelf: flag(d, "shelf") })
  ),
  "file-review": (d) => (only(d, ["file"]), { file: v.handle(d.file) }),
  report: (d) => (only(d, ["id", "offset"]), { id: v.handle(d.id), ...offset(d) }),
  // At most 64 visible and 64 counted files, as core's `showReviewFiles` takes.
  "review-visible": (d) => {
    only(d, ["files", "counts"]);
    return defined({ files: handles(d, "files", 64) ?? [], counts: handles(d, "counts", 64) });
  },
  "review-patch": (d) => (
    only(d, ["file", "index"]),
    // PATCH_LIMIT / CHUNK chunks at most.
    { file: v.handle(d.file), index: v.integer(d.index, 15) }
  ),
  "review-mark": (d) => (only(d, ["file"]), { file: v.handle(d.file) }),
  "review-options": (d) => (
    only(d, ["expand", "ignore"]),
    defined({ expand: flag(d, "expand"), ignore: flag(d, "ignore") })
  ),
  "review-search": (d) => {
    only(d, ["query", "file", "index"]);
    const query = line(d, "query", 256);
    if (!query?.trim()) throw new Error("Invalid query");
    return defined({
      query,
      file: handle(d, "file"),
      index: d.index === undefined ? undefined : v.integer(d.index, 10_000_000),
    });
  },
  // A handle and a line number only: the editor opens the path main resolves.
  "review-editor": (d) => (
    only(d, ["file", "line"]),
    defined({
      file: v.handle(d.file),
      line: d.line === undefined ? undefined : v.integer(d.line, 10_000_000),
    })
  ),
  "review-versions": (d) => (only(d, ["offset"]), offset(d)),
  "submit-inventory": (d) => {
    only(d, ["change", "shelf", "target"]);
    if ((d.change === undefined) === (d.target === undefined))
      throw new Error("Name a changelist or a target");
    if (d.target !== undefined && d.shelf !== undefined)
      throw new Error("A target names its own changelist");
    return defined({
      change: handle(d, "change"),
      shelf: flag(d, "shelf"),
      target: handle(d, "target"),
    });
  },
  "submit-files": (d) => {
    only(d, ["inventory", "toggle", "all", "offset"]);
    if (d.toggle !== undefined && d.all !== undefined) throw new Error("Toggle a file or set all");
    return defined({
      inventory: v.handle(d.inventory),
      toggle: handle(d, "toggle"),
      all: flag(d, "all"),
      ...offset(d),
    });
  },
  "sync-resolve-plan": (d) => (only(d, ["target"]), { target: v.handle(d.target) }),
  merge: (d) => (only(d, []), {}),
  // Three sides, PATCH_LIMIT / CHUNK chunks each at most.
  "merge-chunk": (d) => (
    only(d, ["id", "side", "index"]),
    { id: v.handle(d.id), side: v.integer(d.side, 2), index: v.integer(d.index, 15) }
  ),
  "merge-answer": (d) => (
    only(d, ["id", "answer"]),
    { id: v.handle(d.id), answer: choice(d.answer, ["continue", "cancel"] as const) }
  ),
};

/** Checks the envelope and parses the input for its action; anything else is refused. */
export function toolRequest(action: unknown, data: unknown): ToolCall {
  boundedTool(action, data);
  if (!Object.hasOwn(parsers, action as string)) throw new Error("Unsupported desktop tool");
  const name = action as ToolAction;
  return { action: name, input: (parsers[name] as (d: Input) => unknown)(data) } as ToolCall;
}
