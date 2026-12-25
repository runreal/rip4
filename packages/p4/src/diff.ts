import type { P4 } from "./client.ts";
import { Diff2Schema, type PrintedFile } from "./records.ts";
import { parse } from "./schema.ts";
import type { CommandArg, TaggedRecord } from "./transport.ts";

export interface DiffSide {
  depotFile: string;
  rev: number;
  type: string;
}
export interface DiffPair {
  /** `types`: same content, another file type. `left only` and `right only`: no counterpart. */
  status: "content" | "types" | "identical" | "left only" | "right only" | (string & {});
  left?: DiffSide;
  right?: DiffSide;
  raw: TaggedRecord;
}

/**
 * `p4 diff2`: which files differ between two depot paths, each with an optional
 * revision (`//depot/a/...@12`). It reports pairs only, as tagged output carries no
 * diff text; read the two sides with `printPair`. `changedOnly` leaves out
 * identical pairs, and the server then compares digests only (`-q`).
 */
export async function diff2(
  p4: P4,
  left: CommandArg,
  right: CommandArg,
  { changedOnly = false }: { changedOnly?: boolean } = {},
): Promise<DiffPair[]> {
  const { records } = await p4.run("diff2", [...(changedOnly ? ["-q"] : []), left, right]);
  return records.map((raw) => {
    const row = parse(Diff2Schema, raw, { strict: p4.strictSchemas });
    const side = (depotFile?: string, rev?: number, type?: string) =>
      depotFile !== undefined && rev !== undefined
        ? { depotFile, rev, type: type ?? "" }
        : undefined;
    const from = side(row.depotFile, row.rev, row.type);
    const to = side(row.depotFile2, row.rev2, row.type2);
    return {
      status: row.status,
      ...(from ? { left: from } : {}),
      ...(to ? { right: to } : {}),
      raw,
    };
  });
}

/** `print` answers for these too, with no content. */
const DELETED = new Set(["delete", "move/delete", "purge", "archive"]);

/**
 * The content of two file revisions, for example `//depot/a.txt#3` and
 * `//depot/a.txt@=1234` (shelved). A side that does not exist, or is a deleted
 * revision, is absent.
 */
export async function printPair(
  p4: P4,
  left: string,
  right: string,
): Promise<{ left?: PrintedFile; right?: PrintedFile }> {
  // Two commands: in one, a missing side could not be told from the other.
  const one = async (path: string) => {
    const files = await p4.print([path]);
    if (files.length > 1) throw new Error(`Name one file to compare, not ${path}`);
    return files[0] && DELETED.has(files[0].action) ? undefined : files[0];
  };
  const [before, after] = await Promise.all([one(left), one(right)]);
  return { ...(before ? { left: before } : {}), ...(after ? { right: after } : {}) };
}
