import { execFileSync } from "node:child_process";
import { boot, state } from "./drive.ts";
const { locateToolchain } = await import("@rip4/testkit");
const p4 = (await locateToolchain({ verify: false })).p4;
const run = (...args: string[]) =>
  execFileSync(p4, args, { env: state.env, cwd: state.cwd, encoding: "utf8", maxBuffer: 1 << 28 });
const t = await boot({});
const snap = () => t.shell.getSnapshot();
void t.manager.start();
await t.until("start", () => snap().status === "ready" && snap().queue.length > 0);
// A range that holds a rename (every 100th dev change moves a file) and an add and a delete.
const describe = run("changes", "-s", "submitted", "-m", "400", "//depot/big/d098/...")
  .trim()
  .split("\n");
const moveChange = Number(/Change (\d+)/.exec(describe[0]!)![1]);
const from = moveChange - 60,
  to = moveChange + 5;
await t.shell.openReview({ kind: "range", from, to });
await t.until("range", () => snap().review?.source.kind === "range" && !snap().reviewLoading);
const files = snap().review!.files;
const oracle = run("files", `//...@${from},${to}`).trim().split("\n");
console.log(
  `range @${from},@${to}: rip4 ${files.length} files; p4 files //...@${from},${to}: ${oracle.length}`,
);
const actions: Record<string, number> = {};
for (const file of files) actions[file.action] = (actions[file.action] ?? 0) + 1;
console.log("actions", actions);
const moved = files.filter((file) => /d098/.test(file.identity.path));
console.log(
  moved
    .map(
      (file) =>
        `${file.action} ${file.identity.path} ${file.oldLabel}→${file.newLabel} movedFrom=${(file as { movedFrom?: unknown }).movedFrom ?? "-"}`,
    )
    .join("\n"),
);
console.log(
  "p4 describe of the move change:\n" +
    run("describe", "-s", String(moveChange))
      .split("\n")
      .filter((line) => line.startsWith("..."))
      .join("\n"),
);
// One multi-revision file: compare rip4's labels with the oracle.
const multi =
  files.find(
    (file) =>
      file.action === "edit" && Number(file.newLabel.slice(1)) - Number(file.oldLabel.slice(1)) > 1,
  ) ?? files.find((file) => file.action === "edit")!;
const before = /#(\d+)/.exec(run("files", `${multi.identity.path}@${from - 1}`))![1];
const after = /#(\d+)/.exec(run("files", `${multi.identity.path}@${to}`))![1];
console.log(
  `${multi.identity.path}: rip4 ${multi.oldLabel}→${multi.newLabel}; oracle #${before}→#${after}`,
);
await t.shell.selectReviewFile(multi.identity.key);
await t.until("diff", () => !!snap().reviewDiffs[multi.identity.key]);
const diff = snap().reviewDiffs[multi.identity.key]!;
const oracleDiff = run(
  "diff2",
  "-u",
  `${multi.identity.path}#${before}`,
  `${multi.identity.path}#${after}`,
);
const count = (text: string, sign: string) =>
  text.split("\n").filter((line) => line.startsWith(sign) && !line.startsWith(sign.repeat(3)))
    .length;
console.log(
  `rip4 +${diff.additions} -${diff.deletions}; p4 diff2 +${count(oracleDiff, "+")} -${count(oracleDiff, "-")}`,
);
await t.close();
process.exit(0);
