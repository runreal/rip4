import { constants } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { LabServer } from "../src/index.ts";
export interface FixtureEntry {
  path: string;
  size_bytes: number;
  sha256: string;
  p4_type?: string;
}
export interface FixtureManifest {
  recipe: string;
  file_count: number;
  size_bytes: number;
  tree_sha256: string;
  files: FixtureEntry[];
}

export async function fixture(path: string) {
  const dir = resolve(path);
  const manifest = JSON.parse(
    await readFile(join(dir, "manifest.json"), "utf8"),
  ) as FixtureManifest;
  if (
    !["synthetic-game-v1", "synthetic-many-small-files-v1"].includes(manifest.recipe) ||
    manifest.files.length !== manifest.file_count ||
    manifest.files.some(
      ({ path, size_bytes, sha256 }) =>
        path.startsWith("/") ||
        path.split("/").some((part) => part === ".." || !part) ||
        !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(size_bytes) ||
        size_bytes < 0,
    )
  )
    throw new Error("Not a safe synthetic sibling fixture");
  return { manifest, source: join(dir, "source") };
}

export async function seedScale(server: LabServer, count: number, source?: string) {
  const client = "dev-main",
    cwd = server.workspaceRoot(client);
  const dir = join(cwd, "scale09");
  let expected = count;
  if (source) {
    const data = await fixture(source);
    if (data.manifest.file_count !== count) throw new Error("Incorrect scale fixture count");
    await cp(data.source, dir, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      errorOnExist: true,
      force: false,
    });
    expected = data.manifest.file_count;
    console.log(
      JSON.stringify({
        fixture: data.manifest.recipe,
        files: expected,
        hash: data.manifest.tree_sha256,
      }),
    );
  } else {
    // Standalone CI fallback. This has a similar fan-out but is deliberately
    // labelled separately from the sibling corpus and its distinct content.
    const folders = new Set<string>();
    for (let i = 0; i < count; i += 256)
      await Promise.all(
        Array.from({ length: Math.min(count - i, 256) }, async (_, j) => {
          const n = i + j;
          const file = join(
            dir,
            `set-${Math.floor(n / 2048)}`,
            `group-${Math.floor(n / 64)}`,
            `file-${n}.txt`,
          );
          const parent = dirname(file);
          if (!folders.has(parent)) {
            await mkdir(parent, { recursive: true });
            folders.add(parent);
          }
          await writeFile(file, ("synthetic benchmark " + n + "\n").repeat(64));
        }),
      );
    console.log(JSON.stringify({ fixture: "standalone-ci-scale-v1", files: expected }));
  }
  await server.p4(["-q", "reconcile", "-a", "//dev-main/scale09/..."], { client, cwd });
  await server.p4(["-q", "submit", "-d", "Synthetic scale benchmark", "//dev-main/scale09/..."], {
    client,
    cwd,
  });
  return expected;
}

export async function seedReview(server: LabServer, files = 200) {
  const client = "dev-main",
    cwd = server.workspaceRoot(client),
    path = join(cwd, "review09");
  await mkdir(path);
  const filename = (i: number) => join(path, `${String(i).padStart(3, "0")}.ts`);
  const content = (i: number, changed: boolean) =>
    Array.from(
      { length: i < 6 ? 10000 : 20 },
      (_, line) =>
        `export const row${String(line).padStart(5, "0")} = "${changed && line % 23 === 2 ? "REVISED09" : "BASE09"}-${i}-${line}";`,
    ).join("\n") + "\n";
  await Promise.all(
    Array.from({ length: files }, (_, i) => writeFile(filename(i), content(i, false))),
  );
  await server.p4(["-q", "reconcile", "-a", "//dev-main/review09/..."], { client, cwd });
  await server.p4(["-q", "submit", "-d", "Review benchmark baseline", "//dev-main/review09/..."], {
    client,
    cwd,
  });
  const spec =
    "Change: new\n\nClient: dev-main\n\nUser: dev\n\nDescription:\n\tScale review (200 files)\n";
  const output = await server.p4(["change", "-i"], { client, cwd, stdin: spec });
  const number = Number(/Change (\d+) created/.exec(output.stdout)?.[1]);
  if (!number) throw new Error("Review fixture did not obtain a numbered change");
  await server.p4(["-q", "edit", "-c", String(number), "//dev-main/review09/..."], { client, cwd });
  await Promise.all(
    Array.from({ length: files }, (_, i) => writeFile(filename(i), content(i, true))),
  );
  return number;
}
