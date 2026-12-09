// Deterministic, synthetic depot shaped for the TUI's first screens:
// two users, three workspaces, submitted history, pending numbered and default
// changelists, and one shelved change. All content is invented here.
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LabServer } from "./server.ts";

/**
 * What seeding needs: a stock p4 runner and a place for workspace roots. A disposable
 * LabServer and a long-lived RemoteServer (the Docker lab) both provide it.
 */
export type SeedTarget = Pick<LabServer, "p4" | "workspaceRoot">;

export interface Seeded {
  /** Workspace names by owner. */
  clients: { dev: string[]; alice: string[] };
  submitted: number[];
  /** dev's numbered pending change in dev-main (edit + add). */
  pending: number;
  /** dev's shelved change in dev-main. */
  shelved: number;
  /** alice's pending change in alice-main. */
  alicePending: number;
}

function clientSpec(server: SeedTarget, name: string, owner: string): string {
  return [
    `Client: ${name}`,
    `Owner: ${owner}`,
    `Description:\n\tSynthetic workspace for rip4 tests.`,
    `Root: ${server.workspaceRoot(name)}`,
    `Options: allwrite noclobber nocompress unlocked nomodtime rmdir`.replace(
      "allwrite",
      "noallwrite",
    ),
    `SubmitOptions: submitunchanged`,
    `LineEnd: unix`,
    `View:\n\t//depot/... //${name}/...`,
    "",
  ].join("\n\n");
}

function changeNumber(output: string): number {
  const match =
    /Change (\d+) (created|submitted)/.exec(output) ?? /renamed change (\d+)/.exec(output);
  if (!match) throw new Error(`No change number in: ${output}`);
  return Number(match[1]);
}

export async function seed(server: SeedTarget): Promise<Seeded> {
  const write = (client: string, path: string, content: string | Uint8Array) => {
    const full = join(server.workspaceRoot(client), path);
    mkdirSync(dirname(full), { recursive: true });
    try {
      chmodSync(full, 0o644);
    } catch {}
    writeFileSync(full, content);
  };
  const run = (user: string, client: string, args: string[], stdin?: string) =>
    server.p4(args, {
      user,
      client,
      cwd: server.workspaceRoot(client),
      ...(stdin === undefined ? {} : { stdin }),
    });
  const newChange = async (user: string, client: string, description: string) =>
    changeNumber(
      (
        await run(
          user,
          client,
          ["change", "-i"],
          `Change: new\n\nClient: ${client}\n\nUser: ${user}\n\nDescription:\n\t${description}\n`,
        )
      ).stdout,
    );

  for (const [user, client] of [
    ["dev", "dev-main"],
    ["dev", "dev-feature"],
    ["alice", "alice-main"],
  ] as const) {
    mkdirSync(server.workspaceRoot(client), { recursive: true });
    await server.p4(["client", "-i"], { user, stdin: clientSpec(server, client, user) });
  }

  // Change 1: initial import (text, nested paths, a binary file).
  write("dev-main", "README.md", "# Sample\n\nA synthetic project.\n");
  write("dev-main", "src/app.ts", "export function main() {\n  return greet('world');\n}\n");
  write("dev-main", "src/util.ts", "export const greet = (name: string) => `hello ${name}`;\n");
  write(
    "dev-main",
    "assets/logo.bin",
    new Uint8Array(4096).map((_, i) => (i * 31) & 0xff),
  );
  await run("dev", "dev-main", [
    "add",
    "README.md",
    "src/app.ts",
    "src/util.ts",
    "assets/logo.bin",
  ]);
  const first = changeNumber(
    (await run("dev", "dev-main", ["submit", "-d", "Initial import"])).stdout,
  );

  // Change 2: alice edits a file from her own workspace.
  await run("alice", "alice-main", ["sync", "-q"]);
  await run("alice", "alice-main", ["edit", "src/app.ts"]);
  write(
    "alice-main",
    "src/app.ts",
    "import { greet } from './util';\n\nexport function main() {\n  return greet('world');\n}\n",
  );
  const second = changeNumber(
    (await run("alice", "alice-main", ["submit", "-d", "Import greet explicitly"])).stdout,
  );

  // dev-feature stays at change 1 so it has something to sync.
  await run("dev", "dev-feature", ["sync", "-q", `@${first}`]);
  await run("dev", "dev-main", ["sync", "-q"]);

  // dev: numbered pending change with an edit and an add.
  const pending = await newChange("dev", "dev-main", "WIP: shout the greeting");
  await run("dev", "dev-main", ["edit", "-c", String(pending), "src/util.ts"]);
  write(
    "dev-main",
    "src/util.ts",
    "export const greet = (name: string) => `HELLO ${name.toUpperCase()}`;\n",
  );
  write(
    "dev-main",
    "src/shout.ts",
    "export const shout = (text: string) => text.toUpperCase() + '!';\n",
  );
  await run("dev", "dev-main", ["add", "-c", String(pending), "src/shout.ts"]);

  // dev: default changelist with one open file.
  await run("dev", "dev-main", ["edit", "README.md"]);
  write("dev-main", "README.md", "# Sample\n\nA synthetic project, now with shouting.\n");

  // dev: a shelved change (files shelved, then reverted locally).
  const shelved = await newChange("dev", "dev-main", "Shelved: binary tweak for review");
  await run("dev", "dev-main", ["edit", "-c", String(shelved), "assets/logo.bin"]);
  write(
    "dev-main",
    "assets/logo.bin",
    new Uint8Array(4096).map((_, i) => (i * 17) & 0xff),
  );
  await run("dev", "dev-main", ["shelve", "-c", String(shelved)]);
  await run("dev", "dev-main", ["revert", "-c", String(shelved), "//..."]);

  // alice: pending change someone else might review.
  const alicePending = await newChange("alice", "alice-main", "Rename main to run");
  await run("alice", "alice-main", ["edit", "-c", String(alicePending), "src/app.ts"]);
  write(
    "alice-main",
    "src/app.ts",
    "import { greet } from './util';\n\nexport function run() {\n  return greet('world');\n}\n",
  );

  return {
    clients: { dev: ["dev-main", "dev-feature"], alice: ["alice-main"] },
    submitted: [first, second],
    pending,
    shelved,
    alicePending,
  };
}
