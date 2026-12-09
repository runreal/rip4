import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { CliTransport, P4, fileIdentity, type Output, type Transport } from "@rip4/p4";
import { LabServer, seed, type Seeded } from "@rip4/testkit";
import { analyzeSemanticDiff, ReviewSession } from "../src/index.ts";

describe("multi-CL range diff against LabServer", () => {
  let server: LabServer;
  let seeded: Seeded;
  let p4: P4;
  let clStart: number;
  let clMid: number;
  let clEnd: number;

  beforeAll(async () => {
    server = await LabServer.start();
    seeded = await seed(server);
    const root = server.workspaceRoot("dev-main");
    p4 = new P4(
      new CliTransport({
        port: server.p4port,
        user: "dev",
        client: "dev-main",
        cwd: root,
        env: server.env(),
        executable: server.toolchain.p4,
      }),
      { strict: true },
    );

    const stock = (args: string[]) => server.p4(args, { client: "dev-main", cwd: root });

    // Base CL before our test range: create keep.ts and doomed.ts
    writeFileSync(join(root, "keep.ts"), "export const v = 1;\n");
    writeFileSync(join(root, "doomed.ts"), "export const gone = true;\n");
    await stock(["add", "keep.ts", "doomed.ts"]);
    await stock(["submit", "-d", "Range base"]);

    // clStart: edit keep.ts (v=2), add born.ts, add ephemeral.ts
    await stock(["edit", "keep.ts"]);
    writeFileSync(join(root, "keep.ts"), "export const v = 2;\n");
    writeFileSync(join(root, "born.ts"), "export const b = 1;\n");
    writeFileSync(join(root, "ephemeral.ts"), "export const tmp = 1;\n");
    await stock(["add", "born.ts", "ephemeral.ts"]);
    await stock(["submit", "-d", "Range start"]);
    const latest1 = await p4.changes({ status: "submitted", max: 1 });
    clStart = latest1[0]!.change;

    // clMid: edit keep.ts (v=3), edit born.ts (b=2)
    await stock(["edit", "keep.ts", "born.ts"]);
    writeFileSync(join(root, "keep.ts"), "export const v = 3;\n");
    writeFileSync(join(root, "born.ts"), "export const b = 2;\n");
    await stock(["submit", "-d", "Range mid"]);
    const latest2 = await p4.changes({ status: "submitted", max: 1 });
    clMid = latest2[0]!.change;

    // clEnd: delete doomed.ts, delete ephemeral.ts
    await stock(["delete", "doomed.ts", "ephemeral.ts"]);
    await stock(["submit", "-d", "Range end"]);
    const latest3 = await p4.changes({ status: "submitted", max: 1 });
    clEnd = latest3[0]!.change;
  }, 30_000);

  afterAll(async () => {
    await p4?.close();
    await server?.stop();
  });

  test("combines edits, adds, deletes and omits net-zero add+delete files across @from,@to", async () => {
    const signal = new AbortController().signal;
    const session = await ReviewSession.open(
      p4,
      { kind: "range", from: clStart, to: clEnd },
      { server: server.p4port, root: server.workspaceRoot("dev-main") },
      signal,
    );

    const byPath = new Map(session.files.map((f) => [f.identity.path, f]));
    expect(byPath.has("//depot/ephemeral.ts")).toBe(false);
    expect(byPath.get("//depot/keep.ts")?.action).toBe("edit");
    expect(byPath.get("//depot/born.ts")?.action).toBe("add");
    expect(byPath.get("//depot/doomed.ts")?.action).toBe("delete");
    expect(session.truncated).toBe(false);

    const keepDiff = await session.load(byPath.get("//depot/keep.ts")!.identity.key, signal);
    expect(keepDiff.oldLabel).toBe("#1");
    expect(keepDiff.newLabel).toBe("#3");
    expect(keepDiff.patch).toContain("-export const v = 1;");
    expect(keepDiff.patch).toContain("+export const v = 3;");

    const bornDiff = await session.load(byPath.get("//depot/born.ts")!.identity.key, signal);
    expect(bornDiff.oldLabel).toBe("");
    expect(bornDiff.patch).toContain("+export const b = 2;");

    const doomedDiff = await session.load(byPath.get("//depot/doomed.ts")!.identity.key, signal);
    expect(doomedDiff.oldLabel).toBe("#1");
    expect(doomedDiff.patch).toContain("-export const gone = true;");
  });

  test("single-CL range @clMid,@clMid matches direct submitted diff", async () => {
    const signal = new AbortController().signal;
    const session = await ReviewSession.open(
      p4,
      { kind: "range", from: clMid, to: clMid },
      { server: server.p4port },
      signal,
    );
    const keep = session.files.find((f) => f.identity.path === "//depot/keep.ts")!;
    const diff = await session.load(keep.identity.key, signal);
    expect(diff.patch).toContain("-export const v = 2;");
    expect(diff.patch).toContain("+export const v = 3;");
  });

  test("supports from=1 without issuing an invalid @0 baseline query", async () => {
    const signal = new AbortController().signal;
    const session = await ReviewSession.open(
      p4,
      { kind: "range", from: 1, to: seeded.submitted[1]! },
      { server: server.p4port },
      signal,
    );
    const app = session.files.find((f) => f.identity.path === "//depot/src/app.ts")!;
    expect(app).toBeDefined();
    expect(app.action).toBe("add");
    expect(app.oldLabel).toBe("");
    expect(app.newLabel).toBe("#2");
    const diff = await session.load(app.identity.key, signal);
    expect(diff.oldLabel).toBe("");
    expect(diff.additions).toBeGreaterThan(0);
    expect(diff.deletions).toBe(0);
  });

  test("preserves move/rename pairing for simple, edited, pre-edited, and chained moves in a range", async () => {
    const root = server.workspaceRoot("dev-main");
    const stock = (args: string[]) => server.p4(args, { client: "dev-main", cwd: root });
    const signal = new AbortController().signal;

    mkdirSync(join(root, "moves"), { recursive: true });
    writeFileSync(join(root, "moves/simple-a.ts"), "export const simple = 1;\n");
    writeFileSync(join(root, "moves/edited-a.ts"), "export const edited = 1;\n");
    writeFileSync(join(root, "moves/pre-a.ts"), "export const pre = 1;\n");
    writeFileSync(join(root, "moves/chain-a.ts"), "export const chain = 1;\n");
    await stock(["add", "moves/..."]);
    await stock(["submit", "-d", "Move base", "moves/..."]);

    // CL 1 of range: simple move, move edited-a -> edited-b, edit pre-a, chain-a -> chain-b
    await stock([
      "edit",
      "moves/simple-a.ts",
      "moves/edited-a.ts",
      "moves/pre-a.ts",
      "moves/chain-a.ts",
    ]);
    writeFileSync(join(root, "moves/pre-a.ts"), "export const pre = 2;\n");
    await stock(["move", "moves/simple-a.ts", "moves/simple-b.ts"]);
    await stock(["move", "moves/edited-a.ts", "moves/edited-b.ts"]);
    await stock(["move", "moves/chain-a.ts", "moves/chain-b.ts"]);
    await stock(["submit", "-d", "Move step 1", "moves/..."]);
    const moveFrom = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

    // CL 2 of range: edit edited-b, move pre-a -> pre-b, move chain-b -> chain-c
    await stock(["edit", "moves/edited-b.ts", "moves/pre-a.ts", "moves/chain-b.ts"]);
    writeFileSync(join(root, "moves/edited-b.ts"), "export const edited = 2;\n");
    await stock(["move", "moves/pre-a.ts", "moves/pre-b.ts"]);
    writeFileSync(join(root, "moves/pre-b.ts"), "export const pre = 3;\n");
    await stock(["move", "moves/chain-b.ts", "moves/chain-c.ts"]);
    writeFileSync(join(root, "moves/chain-c.ts"), "export const chain = 2;\n");
    await stock(["submit", "-d", "Move step 2", "moves/..."]);
    const moveTo = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

    const session = await ReviewSession.open(
      p4,
      { kind: "range", from: moveFrom, to: moveTo, scope: { path: "//depot/moves/..." } },
      { server: server.p4port },
      signal,
    );

    const byPath = new Map(session.files.map((f) => [f.identity.path, f]));
    // All move/delete origins and ephemeral intermediates are collapsed into paired move entries.
    expect([...byPath.keys()].sort()).toEqual([
      "//depot/moves/chain-c.ts",
      "//depot/moves/edited-b.ts",
      "//depot/moves/pre-b.ts",
      "//depot/moves/simple-b.ts",
    ]);

    const simple = byPath.get("//depot/moves/simple-b.ts")!;
    expect(simple.action).toBe("move");
    expect(simple.movedFrom?.path).toBe("//depot/moves/simple-a.ts");
    expect(simple.oldLabel).toBe("#1");

    const edited = byPath.get("//depot/moves/edited-b.ts")!;
    expect(edited.action).toBe("move");
    expect(edited.movedFrom?.path).toBe("//depot/moves/edited-a.ts");
    const editedDiff = await session.load(edited.identity.key, signal);
    expect(editedDiff.patch).toContain("-export const edited = 1;");
    expect(editedDiff.patch).toContain("+export const edited = 2;");

    // pre-a was edited from 1->2 in moveFrom and moved to pre-b (3) in moveTo; baseline must be #1!
    const pre = byPath.get("//depot/moves/pre-b.ts")!;
    expect(pre.action).toBe("move");
    expect(pre.movedFrom?.path).toBe("//depot/moves/pre-a.ts");
    expect(pre.oldLabel).toBe("#1");
    const preDiff = await session.load(pre.identity.key, signal);
    expect(preDiff.patch).toContain("-export const pre = 1;");
    expect(preDiff.patch).toContain("+export const pre = 3;");

    // Chained move chain-a -> chain-b -> chain-c pairs chain-c with chain-a#1.
    const chain = byPath.get("//depot/moves/chain-c.ts")!;
    expect(chain.action).toBe("move");
    expect(chain.movedFrom?.path).toBe("//depot/moves/chain-a.ts");
    expect(chain.oldLabel).toBe("#1");
    const chainDiff = await session.load(chain.identity.key, signal);
    expect(chainDiff.patch).toContain("-export const chain = 1;");
    expect(chainDiff.patch).toContain("+export const chain = 2;");
  });

  test("handles integrate/branch, binary files, and type changes across a range", async () => {
    const root = server.workspaceRoot("dev-main");
    const stock = (args: string[]) => server.p4(args, { client: "dev-main", cwd: root });
    const signal = new AbortController().signal;

    mkdirSync(join(root, "integ/main"), { recursive: true });
    mkdirSync(join(root, "integ/rel"), { recursive: true });
    writeFileSync(join(root, "integ/main/src.ts"), "export const x = 1;\n");
    writeFileSync(join(root, "integ/main/existing.ts"), "export const y = 1;\n");
    writeFileSync(join(root, "integ/rel/existing.ts"), "export const y = 0;\n");
    writeFileSync(join(root, "integ/blob.bin"), new Uint8Array([0, 1, 2, 3]));
    writeFileSync(join(root, "integ/morph.dat"), new Uint8Array([0, 255, 1, 2]));
    await stock(["add", "integ/main/...", "integ/rel/..."]);
    await stock(["add", "-t", "binary", "integ/blob.bin", "integ/morph.dat"]);
    await stock(["submit", "-d", "Integ/binary base", "integ/..."]);

    // Range: branch src.ts -> rel/src.ts, integrate main/existing.ts -> rel/existing.ts,
    // edit blob.bin, and change morph.dat from binary -> text.
    await stock(["integrate", "//depot/integ/main/src.ts", "//depot/integ/rel/src.ts"]);
    await stock(["integrate", "//depot/integ/main/existing.ts", "//depot/integ/rel/existing.ts"]);
    await stock(["resolve", "-at", "integ/rel/existing.ts"]);
    await stock(["edit", "integ/blob.bin"]);
    writeFileSync(join(root, "integ/blob.bin"), new Uint8Array([4, 5, 6, 7]));
    await stock(["edit", "-t", "text", "integ/morph.dat"]);
    writeFileSync(join(root, "integ/morph.dat"), "now plain text\n");
    await stock(["submit", "-d", "Integ/binary/typechange range", "integ/..."]);
    const cl = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

    const session = await ReviewSession.open(
      p4,
      { kind: "range", from: cl, to: cl, scope: { path: "//depot/integ/..." } },
      { server: server.p4port },
      signal,
    );

    const byPath = new Map(session.files.map((f) => [f.identity.path, f]));
    expect(byPath.get("//depot/integ/rel/src.ts")?.action).toBe("branch");
    expect(byPath.get("//depot/integ/rel/existing.ts")?.action).toBe("integrate");
    expect(byPath.get("//depot/integ/blob.bin")?.action).toBe("edit");
    expect(byPath.get("//depot/integ/morph.dat")?.action).toBe("edit");

    const branchedDiff = await session.load(
      byPath.get("//depot/integ/rel/src.ts")!.identity.key,
      signal,
    );
    expect(branchedDiff.patch).toContain("+export const x = 1;");

    const integDiff = await session.load(
      byPath.get("//depot/integ/rel/existing.ts")!.identity.key,
      signal,
    );
    expect(integDiff.patch).toContain("-export const y = 0;");
    expect(integDiff.patch).toContain("+export const y = 1;");

    const binDiff = await session.load(byPath.get("//depot/integ/blob.bin")!.identity.key, signal);
    expect(binDiff.binary).toBe(true);
    expect(binDiff.patch).toBeUndefined();

    // morph.dat changed from binary -> text: must not attempt to text-diff binary baseline bytes.
    const morphDiff = await session.load(
      byPath.get("//depot/integ/morph.dat")!.identity.key,
      signal,
    );
    expect(morphDiff.binary).toBe(true);
    expect(morphDiff.summary).toContain("binary -> text");
    expect(morphDiff.patch).toBeUndefined();
  });

  test("supports path, folder, user, changes, and maxFiles scoping (E1) and files outside client view", async () => {
    const devRoot = server.workspaceRoot("dev-main");
    const aliceRoot = server.workspaceRoot("alice-main");
    const devStock = (args: string[]) => server.p4(args, { client: "dev-main", cwd: devRoot });
    const aliceStock = (args: string[]) =>
      server.p4(args, { user: "alice", client: "alice-main", cwd: aliceRoot });
    const signal = new AbortController().signal;

    mkdirSync(join(devRoot, "scope/a"), { recursive: true });
    mkdirSync(join(devRoot, "scope/b"), { recursive: true });
    writeFileSync(join(devRoot, "scope/a/dev1.ts"), "export const d1 = 1;\n");
    writeFileSync(join(devRoot, "scope/b/dev2.ts"), "export const d2 = 1;\n");
    await devStock(["add", "scope/..."]);
    await devStock(["submit", "-d", "Scope dev cl1", "scope/..."]);
    const clDev1 = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

    mkdirSync(join(aliceRoot, "scope/a"), { recursive: true });
    writeFileSync(join(aliceRoot, "scope/a/alice1.ts"), "export const a1 = 1;\n");
    await aliceStock(["add", "scope/a/alice1.ts"]);
    await aliceStock(["submit", "-d", "Scope alice cl", "scope/a/alice1.ts"]);

    writeFileSync(join(devRoot, "scope/b/dev3.ts"), "export const d3 = 1;\n");
    await devStock(["add", "scope/b/dev3.ts"]);
    await devStock(["submit", "-d", "Scope dev cl2", "scope/b/dev3.ts"]);
    const clDev2 = (await p4.changes({ status: "submitted", max: 1 }))[0]!.change;

    // 1. Path scope: only //depot/scope/a/...
    const byPathScope = await ReviewSession.open(
      p4,
      { kind: "range", from: clDev1, to: clDev2, scope: { path: "//depot/scope/a/..." } },
      { server: server.p4port },
      signal,
    );
    expect(byPathScope.files.map((f) => f.identity.path).sort()).toEqual([
      "//depot/scope/a/alice1.ts",
      "//depot/scope/a/dev1.ts",
    ]);

    // 2. Folder scope: recursive directory identity
    const byFolder = await ReviewSession.open(
      p4,
      {
        kind: "range",
        from: clDev1,
        to: clDev2,
        scope: { folder: fileIdentity({ depotFile: "//depot/scope/b" }) },
      },
      { server: server.p4port },
      signal,
    );
    expect(byFolder.files.map((f) => f.identity.path).sort()).toEqual([
      "//depot/scope/b/dev2.ts",
      "//depot/scope/b/dev3.ts",
    ]);

    // 3. User scope: only alice's CLs in [clDev1, clDev2]
    const byUser = await ReviewSession.open(
      p4,
      {
        kind: "range",
        from: clDev1,
        to: clDev2,
        scope: { path: "//depot/scope/...", user: "alice" },
      },
      { server: server.p4port },
      signal,
    );
    expect(byUser.files.map((f) => f.identity.path)).toEqual(["//depot/scope/a/alice1.ts"]);

    // 4. Explicit changes scope: [clDev1, clDev2] excludes clAlice
    const byChanges = await ReviewSession.open(
      p4,
      {
        kind: "range",
        from: clDev1,
        to: clDev2,
        scope: { path: "//depot/scope/...", changes: [clDev1, clDev2] },
      },
      { server: server.p4port },
      signal,
    );
    expect(byChanges.files.map((f) => f.identity.path).sort()).toEqual([
      "//depot/scope/a/dev1.ts",
      "//depot/scope/b/dev2.ts",
      "//depot/scope/b/dev3.ts",
    ]);

    // 5. maxFiles cap sets truncated = true
    const capped = await ReviewSession.open(
      p4,
      {
        kind: "range",
        from: clDev1,
        to: clDev2,
        scope: { path: "//depot/scope/...", maxFiles: 2 },
      },
      { server: server.p4port },
      signal,
    );
    expect(capped.files.length).toBe(2);
    expect(capped.truncated).toBe(true);

    // 6. Files outside client view: narrow client mapping only //depot/src/... still reviews //depot/scope/...
    const narrowRoot = server.workspaceRoot("dev-narrow-range");
    mkdirSync(narrowRoot, { recursive: true });
    await server.p4(["client", "-i"], {
      stdin: `Client: dev-narrow-range\nOwner: dev\nRoot: ${narrowRoot}\nView:\n\t//depot/src/... //dev-narrow-range/src/...\n`,
    });
    const narrowP4 = p4.with({ client: "dev-narrow-range", cwd: narrowRoot });
    const outside = await ReviewSession.open(
      narrowP4,
      { kind: "range", from: clDev1, to: clDev2, scope: { path: "//depot/scope/a/..." } },
      { server: server.p4port },
      signal,
    );
    expect(outside.files.map((f) => f.identity.path).sort()).toEqual([
      "//depot/scope/a/alice1.ts",
      "//depot/scope/a/dev1.ts",
    ]);
    const outsideDiff = await outside.load(outside.files[0]!.identity.key, signal);
    expect(outsideDiff.additions).toBe(1);
    await server.p4(["client", "-d", "dev-narrow-range"]);
  });

  test("treats purge and archive head actions as deleted so print is not called", async () => {
    const printed: string[] = [];
    const transport: Transport = {
      kind: "mock",
      persistent: false,
      with: () => transport,
      close: async () => {},
      async *run(command, args): AsyncIterable<Output> {
        if (command === "print") {
          printed.push(args.map(String).join(" "));
          yield { kind: "text", data: new TextEncoder().encode("old content\n") };
          return;
        }
        if (command === "files") {
          const arg = String(args[0] ?? "");
          if (arg.endsWith("@2,3")) {
            yield {
              kind: "stat",
              record: Object.assign(Object.create(null), {
                depotFile: "//depot/purged.txt",
                rev: "2",
                change: "3",
                action: "purge",
                type: "text",
                time: "1700000000",
              }),
            };
            yield {
              kind: "stat",
              record: Object.assign(Object.create(null), {
                depotFile: "//depot/archived.txt",
                rev: "2",
                change: "3",
                action: "archive",
                type: "text",
                time: "1700000000",
              }),
            };
          } else {
            for (const spec of args.map(String)) {
              const path = spec.replace(/@\d+$/, "");
              yield {
                kind: "stat",
                record: Object.assign(Object.create(null), {
                  depotFile: path,
                  rev: "1",
                  change: "1",
                  action: "add",
                  type: "text",
                  time: "1700000000",
                }),
              };
            }
          }
        }
      },
    };
    const mockP4 = new P4(transport, { strict: true });
    const signal = new AbortController().signal;
    const session = await ReviewSession.open(
      mockP4,
      { kind: "range", from: 2, to: 3 },
      { server: "mock" },
      signal,
    );
    expect(session.files.map((f) => [f.identity.path, f.action])).toEqual([
      ["//depot/purged.txt", "purge"],
      ["//depot/archived.txt", "archive"],
    ]);
    const purgedDiff = await session.load(session.files[0]!.identity.key, signal);
    expect(purgedDiff.deletions).toBe(1);
    expect(purgedDiff.additions).toBe(0);
    // Print was called ONLY for the #1 baseline, never for the purged #2 revision.
    expect(printed).toEqual(["-q //depot/purged.txt#1"]);
  });

  test("rejects inverted, non-positive, or malformed range inputs", async () => {
    const signal = new AbortController().signal;
    await expect(
      ReviewSession.open(
        p4,
        { kind: "range", from: clEnd, to: clStart },
        { server: server.p4port },
        signal,
      ),
    ).rejects.toThrow(/ordered positive/);
    await expect(
      ReviewSession.open(
        p4,
        { kind: "range", from: 0, to: seeded.submitted[0]! },
        { server: server.p4port },
        signal,
      ),
    ).rejects.toThrow(/ordered positive/);
    await expect(
      ReviewSession.open(
        p4,
        { kind: "range", from: clStart, to: clEnd, scope: { path: "not-a-depot-path" } },
        { server: server.p4port },
        signal,
      ),
    ).rejects.toThrow(/depot or workspace path/);
    await expect(
      ReviewSession.open(
        p4,
        { kind: "range", from: clStart, to: clEnd, scope: { maxFiles: 0 } },
        { server: server.p4port },
        signal,
      ),
    ).rejects.toThrow(/maxFiles/);
    await expect(
      ReviewSession.open(
        p4,
        { kind: "range", from: clStart, to: clEnd, scope: { changes: [0] } },
        { server: server.p4port },
        signal,
      ),
    ).rejects.toThrow(/positive changelist/);
  });
});

describe("analyzeSemanticDiff", () => {
  test("classifies logic edits, moved blocks, renamed symbols, and reformatted lines", () => {
    const patch = [
      "--- //depot/src/calc.ts#1",
      "+++ //depot/src/calc.ts#2",
      "@@ -1,6 +1,2 @@ export function helperTop()",
      "-export function helperMove(x: number) {",
      "-  const scaled = x * 2;",
      "-  return scaled + 1;",
      "-}",
      " export const KEEP = 1;",
      "@@ -10,4 +6,4 @@ export function compute(items: number[])",
      " export function compute(items: number[]) {",
      "-  const totalVal = items.reduce((a, b) => a + b, 0);",
      "-  return totalVal;",
      "+  const sumAmount = items.reduce((a, b) => a + b, 0);",
      "+  return sumAmount;",
      " }",
      "@@ -20,3 +16,3 @@ export function formatCheck()",
      "-  const   spaced  =  [ 1 , 2 , 3 ] ;",
      "+  const spaced = [1, 2, 3];",
      "@@ -30,4 +26,4 @@ export function businessLogic(n: number)",
      " export function businessLogic(n: number) {",
      "-  return n + 1;",
      "+  return n > 0 ? n * 3 : 0;",
      " }",
      "@@ -40,2 +36,6 @@ // bottom",
      " export const END = true;",
      "+export function helperMove(x: number) {",
      "+  const scaled = x * 2;",
      "+  return scaled + 1;",
      "+}",
    ].join("\n");

    const res = analyzeSemanticDiff(patch, "//depot/src/calc.ts");
    expect(res.supported).toBe(true);
    expect(res.language).toBe("typescript");
    expect(res.summary.logicEdits).toBe(1);
    expect(res.summary.moved).toBe(1);
    expect(res.summary.renamed).toBe(1);
    expect(res.summary.reformatted).toBe(1);

    // Logic edits appear before purely structural groups
    expect(res.groups[0]!.symbolName).toBe("businessLogic");
    expect(res.groups[0]!.changeKind).toBe("logic-edit");
    expect(res.groups[0]!.structuralOnly).toBe(false);

    const renamedGroup = res.groups.find((g) => g.changeKind === "renamed");
    expect(renamedGroup?.oldName).toBe("totalVal");
    expect(renamedGroup?.newName).toBe("sumAmount");

    const movedGroup = res.groups.find((g) => g.changeKind === "moved");
    expect(movedGroup?.symbolName).toBe("helperMove");
    expect(movedGroup?.structuralOnly).toBe(true);
  });

  test("falls back gracefully for unsupported languages and oversized patches", () => {
    const patch = "@@ -1,1 +1,1 @@\n-hello\n+world\n";
    const unsupported = analyzeSemanticDiff(patch, "//depot/docs/README.md");
    expect(unsupported.supported).toBe(false);
    expect(unsupported.fallbackReason).toBe("unsupported-language");

    const oversized = analyzeSemanticDiff(patch, "//depot/src/big.ts", { maxBytes: 10 });
    expect(oversized.supported).toBe(false);
    expect(oversized.fallbackReason).toBe("oversized-file");
  });
});
