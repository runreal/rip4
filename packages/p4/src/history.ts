import type { P4 } from "./client.ts";
import { fileArgument, fileIdentity, type FileIdentity } from "./changelists.ts";
import type { CommandArg } from "./transport.ts";

export interface FileRevision {
  readonly revision: number;
  readonly change: number;
  readonly action: string;
  readonly type: string;
  readonly author: string;
  readonly description: string;
  readonly time: number;
}
const exact = (file: FileIdentity) =>
  file.path.startsWith("//") && !/[*@#\r\n\0]|\.\.\./.test(file.path);
export async function fileHistory(
  p4: P4,
  file: FileIdentity,
  limit = 25,
): Promise<readonly FileRevision[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !exact(file))
    throw new Error("Invalid file history request");
  const record = (await p4.run("filelog", ["-l", "-m", String(limit), fileArgument(file)]))
    .records[0];
  if (!record || fileIdentity(record).key !== file.key) return [];
  return Object.keys(record)
    .flatMap((key) => {
      const i = /^rev(\d+)$/.exec(key)?.[1];
      if (i === undefined) return [];
      const revision = Number(record[key]),
        change = Number(record["change" + i]),
        time = Number(record["time" + i]);
      if (![revision, change, time].every(Number.isFinite))
        throw new Error("Malformed Perforce revision metadata");
      return [
        {
          revision,
          change,
          time,
          action: record["action" + i] ?? "",
          type: record["type" + i] ?? "",
          author: record["user" + i] ?? "",
          description: record["desc" + i] ?? "",
        },
      ];
    })
    .sort((a, b) => b.revision - a.revision);
}
export function revisionSpec(file: FileIdentity, rev: number): CommandArg {
  if (!Number.isSafeInteger(rev) || rev < 1 || !exact(file))
    throw new Error("Enter an exact depot file and positive revision");
  const raw = fileArgument(file);
  return typeof raw === "string" ? `${raw}#${rev}` : Buffer.concat([raw, Buffer.from(`#${rev}`)]);
}
