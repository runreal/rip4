import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

// The release runs it with Node alone, which removes types but compiles nothing. So every source
// file that it imports must do without syntax such as parameter properties.
test("the npm publish script starts in plain Node", () => {
  const script = fileURLToPath(new URL("../../../scripts/release/npm-publish.ts", import.meta.url));
  const { stderr } = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect(stderr).toContain("Usage: npm-publish.ts");
});
