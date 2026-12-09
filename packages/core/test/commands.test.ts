import { afterAll, expect, test } from "vite-plus/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  catalogue,
  command,
  keyLabel,
  keysFor,
  loadBindings,
  matchesCommandShortcut,
  parseShortcut,
  score,
} from "../src/index.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
async function keysFile(text: string | undefined) {
  const dir = await mkdtemp(join(tmpdir(), "rip4-keys-"));
  dirs.push(dir);
  const path = join(dir, "keys.json");
  if (text !== undefined) await writeFile(path, text);
  return path;
}

test("the catalogue has unique ids, and each names a group, a title and its keys", () => {
  const ids = catalogue.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const entry of catalogue) {
    expect(entry.title.length).toBeGreaterThan(0);
    expect(command(entry.id)).toBe(entry);
  }
  expect(command("palette")).toMatchObject({ group: "chrome", keys: ["ctrl+p"], hint: "palette" });
  expect(command("swarm-configure").keys).toEqual([]);
});

test("an override replaces a command's keys; others keep their defaults", () => {
  expect(keysFor("quit", {})).toEqual(["q"]);
  expect(keysFor("quit", { quit: ["ctrl+q"] })).toEqual(["ctrl+q"]);
  expect(keysFor("help", { quit: ["ctrl+q"] })).toEqual(["?", "f1"]);
});

test("key labels name keys the way the help shows them", () => {
  expect(keyLabel("shift+v")).toBe("V");
  expect(keyLabel("ctrl+s")).toBe("Ctrl+S");
  expect(keyLabel("ctrl+pagedown")).toBe("Ctrl+PgDn");
  expect(keyLabel("return")).toBe("Enter");
  expect(keyLabel("escape")).toBe("Esc");
  expect(keyLabel("f1")).toBe("F1");
  expect(keyLabel("?")).toBe("?");
  expect(keyLabel("j")).toBe("j");
});

test("keys.json overrides load; a missing file is no overrides; a bad one is refused", async () => {
  expect(await loadBindings(await keysFile(undefined))).toEqual({});
  expect(await loadBindings(await keysFile('{"quit":["ctrl+q"],"help":["f2"]}'))).toEqual({
    quit: ["ctrl+q"],
    help: ["f2"],
  });
  for (const bad of [
    "[]",
    "null",
    '{"nope":["x"]}',
    '{"quit":[]}',
    '{"quit":[" "]}',
    '{"quit":"q"}',
  ])
    await expect(loadBindings(await keysFile(bad))).rejects.toThrow();
  await expect(loadBindings(await keysFile("{"))).rejects.toThrow(SyntaxError);
});

test("palette scores rank exact substrings first, then in-order letters; no match is -1", () => {
  expect(score("", "Quit")).toBe(0);
  expect(score("quit", "Quit")).toBe(1000);
  expect(score("sync", "Preview workspace sync")).toBe(1000 - "Preview workspace ".length);
  expect(score("pws", "Preview workspace sync")).toBeGreaterThan(0);
  expect(score("pws", "Preview workspace sync")).toBeLessThan(1000 - 30);
  expect(score("zz", "Quit")).toBe(-1);
});

test("parseShortcut and keyLabel handle + as a key and with modifiers", () => {
  expect(parseShortcut("+")).toEqual({ key: "+", ctrl: false, alt: false, shift: false });
  expect(parseShortcut("ctrl++")).toEqual({ key: "+", ctrl: true, alt: false, shift: false });
  expect(parseShortcut("ctrl+shift++")).toEqual({ key: "+", ctrl: true, alt: false, shift: true });
  expect(parseShortcut("shift+v")).toEqual({ key: "v", ctrl: false, alt: false, shift: true });
  expect(keyLabel("+")).toBe("+");
  expect(keyLabel("ctrl++")).toBe("Ctrl++");
});

test("matchesCommandShortcut matches every punctuation binding in catalogue as raw terminal input", () => {
  const punctuationBindings = new Set<string>();
  for (const entry of catalogue) {
    for (const k of entry.keys) {
      const parsed = parseShortcut(k);
      if (parsed.key.length === 1 && !/[a-z]/.test(parsed.key)) {
        punctuationBindings.add(k);
      }
    }
  }
  // Sanity check: all known punctuation bindings are present.
  for (const expected of ["?", "=", "]", "[", "/", "+", "-", "0"]) {
    expect(punctuationBindings.has(expected)).toBe(true);
  }
  for (const binding of punctuationBindings) {
    const parsed = parseShortcut(binding);
    const rawKey = {
      name: "char",
      text: parsed.key,
      base: parsed.key,
      ctrl: parsed.ctrl,
      alt: parsed.alt,
      shift: false,
    };
    expect(matchesCommandShortcut(rawKey, binding)).toBe(true);
    // Also matches when an enhanced terminal reports shift: true for shifted punctuation like + or ?.
    expect(matchesCommandShortcut({ ...rawKey, shift: true }, binding)).toBe(true);
    // Does not match with unexpected ctrl or alt modifier.
    expect(matchesCommandShortcut({ ...rawKey, ctrl: !parsed.ctrl }, binding)).toBe(false);
    expect(matchesCommandShortcut({ ...rawKey, alt: !parsed.alt }, binding)).toBe(false);
    // Does not match a different character.
    expect(matchesCommandShortcut({ ...rawKey, text: "x", base: "x" }, binding)).toBe(false);
  }
});

test("matchesCommandShortcut handles raw letters, shift+letter, ctrl+key, space, and named keys", () => {
  // Lowercase vs uppercase raw terminal input
  expect(
    matchesCommandShortcut(
      { name: "char", text: "v", base: "v", ctrl: false, alt: false, shift: false },
      "v",
    ),
  ).toBe(true);
  expect(
    matchesCommandShortcut(
      { name: "char", text: "V", base: "v", ctrl: false, alt: false, shift: false },
      "v",
    ),
  ).toBe(false);
  expect(
    matchesCommandShortcut(
      { name: "char", text: "V", base: "v", ctrl: false, alt: false, shift: false },
      "shift+v",
    ),
  ).toBe(true);
  expect(
    matchesCommandShortcut(
      { name: "char", text: "v", base: "v", ctrl: false, alt: false, shift: true },
      "shift+v",
    ),
  ).toBe(true);

  // Ctrl+key and Ctrl++
  expect(
    matchesCommandShortcut(
      { name: "char", text: "p", base: "p", ctrl: true, alt: false, shift: false },
      "ctrl+p",
    ),
  ).toBe(true);
  expect(
    matchesCommandShortcut(
      { name: "char", text: "+", base: "+", ctrl: true, alt: false, shift: false },
      "ctrl++",
    ),
  ).toBe(true);

  // Space as raw char " " and as named key
  expect(
    matchesCommandShortcut(
      { name: "char", text: " ", base: "space", ctrl: false, alt: false, shift: false },
      "space",
    ),
  ).toBe(true);
  expect(
    matchesCommandShortcut(
      { name: "space", text: "", base: "space", ctrl: false, alt: false, shift: false },
      "space",
    ),
  ).toBe(true);

  // Named keys
  expect(
    matchesCommandShortcut(
      { name: "f1", text: "", base: "f1", ctrl: false, alt: false, shift: false },
      "f1",
    ),
  ).toBe(true);
  expect(
    matchesCommandShortcut(
      { name: "enter", text: "", base: "enter", ctrl: false, alt: false, shift: false },
      "return",
    ),
  ).toBe(true);
});
