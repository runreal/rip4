import { afterEach, expect, test } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESKTOP_COMMANDS } from "../src/shared/api.ts";
import { commandList, loadKeys } from "../src/server/commands.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function keysFile(text?: string) {
  const dir = mkdtempSync(join(tmpdir(), "rip4-keys-"));
  dirs.push(dir);
  const path = join(dir, "keys.json");
  if (text !== undefined) writeFileSync(path, text);
  return { dir, path };
}

test("keys.json overrides are applied in main and sent as keys and labels", async () => {
  const { path } = keysFile(JSON.stringify({ refresh: ["ctrl+r", "f5"], palette: ["ctrl+k"] }));
  const list = commandList(await loadKeys(path));
  expect(list.error).toBe("");
  expect(list.commands.map((item) => item.id)).toEqual([...DESKTOP_COMMANDS]);
  expect(list.commands.find((item) => item.id === "refresh")).toEqual({
    id: "refresh",
    title: "Refresh workspace",
    group: "global",
    keys: ["ctrl+r", "f5"],
    labels: ["Ctrl+R", "F5"],
  });
  expect(list.commands.find((item) => item.id === "palette")?.keys).toEqual(["ctrl+k"]);
  // Commands left out keep the catalogue's keys.
  expect(list.commands.find((item) => item.id === "next-change")).toMatchObject({
    keys: ["shift+j"],
    labels: ["J"],
  });
});

test("a bad keys.json is reported without its path and the defaults apply", async () => {
  for (const [text, reason] of [
    ["{ not json", /not valid JSON/],
    [JSON.stringify({ "no-such-command": ["x"] }), /Invalid keyboard binding for no-such-command/],
    [JSON.stringify({ refresh: [] }), /Invalid keyboard binding for refresh/],
    ["[]", /must be an object/],
  ] as const) {
    const { dir, path } = keysFile(text);
    const keys = await loadKeys(path);
    expect(keys.overrides).toEqual({});
    expect(keys.error).toMatch(reason);
    expect(keys.error).toContain("default keys apply");
    expect(keys.error).not.toContain(dir);
    expect(commandList(keys).commands.find((item) => item.id === "refresh")?.keys).toEqual(["r"]);
  }
  // A missing file is not an error.
  expect(await loadKeys(keysFile().path)).toEqual({ overrides: {}, error: "" });
  // A file that cannot be read names only the kind of failure.
  const { dir } = keysFile();
  const unreadable = await loadKeys(dir);
  expect(unreadable.error).toMatch(/could not be read \(EISDIR\)/);
  expect(unreadable.error).not.toContain(dir);
});
