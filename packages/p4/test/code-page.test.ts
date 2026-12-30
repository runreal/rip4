import { expect, test } from "vite-plus/test";
import {
  MarshalDecoder,
  P4,
  UnicodeModes,
  connectionCodePage,
  decodeField,
  editChange,
  encodeArguments,
  encodeField,
  encodeMarshal,
  rawBytes,
  setField,
  windowsCodePage,
  type Output,
  type TaggedRecord,
  type Transport,
} from "../src/index.ts";

const page = windowsCodePage(1252)!;
const latin = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const utf8 = (text: string) => new Uint8Array(Buffer.from(text));
function field(key: string, bytes: Uint8Array) {
  const record: TaggedRecord = Object.create(null);
  setField(record, key, bytes, page);
  return { text: record[key], raw: rawBytes(record, key) };
}

test("every single byte survives a round trip", () => {
  const all = Uint8Array.from({ length: 256 }, (_, byte) => byte);
  expect(page.encode(page.decode(all)!)).toEqual(all);
});

// The bytes are what WideCharToMultiByte writes for each code page.
test.each([
  [874, "ก", [0xa1]],
  [932, "東京∵髙", [0x93, 0x8c, 0x8b, 0x9e, 0x81, 0xe6, 0xfb, 0xfc]],
  [936, "中文€﨑", [0xd6, 0xd0, 0xce, 0xc4, 0x80, 0xfe, 0x44]],
  // The second is in the Unified Hangul Code only.
  [949, "한똠힣", [0xc7, 0xd1, 0x8c, 0x63, 0xc6, 0x52]],
  [950, "十中═", [0xa4, 0x51, 0xa4, 0xa4, 0xf9, 0xf9]],
  [1251, "Пр", [0xcf, 0xf0]],
  [1252, "€é", [0x80, 0xe9]],
])("code page %i encodes %s as Windows does", (number, text, bytes) => {
  const codePage = windowsCodePage(number)!;
  expect([...codePage.encode(text)!]).toEqual(bytes);
  expect(codePage.decode(Uint8Array.from(bytes))).toBe(text);
});

test("UTF-8 systems and unknown code pages have no table", () => {
  expect(windowsCodePage(65001)).toBeUndefined();
  expect(windowsCodePage(NaN)).toBeUndefined();
  expect(page.encode("東")).toBeUndefined();
});

test("paths are read and written in the code page", () => {
  for (const path of ["//depot/Größe é.txt", "C:\\é\\a.txt", '"//depot/é x" "//ws/é x"']) {
    expect(field("depotFile", latin(path))).toEqual({ text: path, raw: undefined });
    expect(encodeField("View", path, page)).toEqual(latin(path));
  }
  // Valid UTF-8 is still the name that Windows gives the file on disk.
  const added = field("depotFile", utf8("//depot/é.txt"));
  expect(added).toEqual({ text: "//depot/Ã©.txt", raw: undefined });
  expect(encodeField("Files", added.text!, page)).toEqual(utf8("//depot/é.txt"));
});

test("descriptions stay UTF-8, and other text keeps its exact bytes", () => {
  expect(field("desc", utf8("//depot/é"))).toEqual({ text: "//depot/é", raw: undefined });
  expect(field("Description", latin("é"))).toEqual({ text: "é", raw: latin("é") });
  expect(encodeField("Description", "//depot/é", page)).toEqual(utf8("//depot/é"));
  expect(encodeField("Files", "//depot/東.txt", page)).toEqual(utf8("//depot/東.txt"));
});

test("a form survives the marshal codec", () => {
  const form = { Description: "é", Files0: "//depot/é.txt" };
  expect(new MarshalDecoder(page).push(encodeMarshal(form, page))[0]!.fields).toEqual(form);
});

test("names and settings use the code page in forms and in output", () => {
  for (const key of [
    "Client",
    "clientName",
    "Owner",
    "user",
    "View0",
    "otherOpen0",
    "actionOwner",
  ]) {
    expect(field(key, latin("büro"))).toEqual({ text: "büro", raw: undefined });
    expect(encodeField(key, "büro", page)).toEqual(latin("büro"));
  }
  expect(encodeField("Description", "büro", page)).toEqual(utf8("büro"));
});

test("a message that starts with a path spells it as records do", () => {
  const text = (bytes: Uint8Array) => decodeField("data", bytes, page).text;
  expect(text(utf8("//depot/ö.txt - not opened"))).toBe("//depot/Ã¶.txt - not opened");
  expect(text(latin("Größe"))).toBe("Größe");
});

test("a name that the code page cannot hold keeps its exact bytes", () => {
  const record: TaggedRecord = Object.create(null);
  const bytes = utf8("//depot/語.txt");
  setField(record, "Files0", bytes, windowsCodePage(932));
  expect(record.Files0).toBe("//depot/語.txt");
  expect(rawBytes(record, "Files0")).toEqual(bytes);
});

test("an explicit charset is never asked about or given a code page", async () => {
  const ask = () => Promise.reject(new Error("asked"));
  for (const charset of ["utf8", "utf8-bom", "winansi", "shiftjis"])
    expect(await connectionCodePage(charset, ask)).toBeUndefined();
  expect(await connectionCodePage(undefined, async () => true)).toBeUndefined();
  expect(await connectionCodePage(undefined, async () => undefined)).toBeUndefined();
});

test("a changelist whose file names cannot be sent back is not edited", async () => {
  const form: TaggedRecord = Object.create(null);
  Object.assign(form, { Change: "7", Status: "pending", Description: "old" });
  setField(form, "Files0", utf8("//depot/語.txt"), windowsCodePage(932));
  const commands: string[] = [];
  const transport: Transport = {
    kind: "fake",
    persistent: false,
    async *run(command, args) {
      commands.push([command, ...args].join(" "));
      yield { kind: "stat", record: form } satisfies Output;
    },
    with: () => transport,
    close: async () => {},
  };
  await expect(editChange(new P4(transport), 7, "new")).rejects.toThrow("Use stock p4");
  expect(commands).toEqual(["change -o 7"]);
});

test("callers share one question to a server, and the last to give up cancels it", async () => {
  const modes = new UnicodeModes();
  const asked: { signal: AbortSignal; answer: (unicode?: string) => void }[] = [];
  const ask = (signal?: AbortSignal) =>
    modes.get("server", "lane", signal, async function* (shared): AsyncGenerator<Output> {
      const record = await new Promise<TaggedRecord>((ok, fail) => {
        asked.push({
          signal: shared,
          answer: (serverVersion) => ok(serverVersion ? { serverVersion } : {}),
        });
        shared.addEventListener("abort", () => fail(shared.reason));
      });
      yield { kind: "stat", record };
    });
  const [first, second] = [new AbortController(), new AbortController()];
  const gone = [ask(first.signal), ask(second.signal)].map((answer) =>
    expect(answer).rejects.toMatchObject({ name: "AbortError" }),
  );
  await Promise.resolve();
  first.abort();
  await gone[0];
  expect(asked.map(({ signal }) => signal.aborted)).toEqual([false]);
  second.abort();
  await gone[1];
  expect(asked[0]!.signal.aborted).toBe(true);

  const unknown = ask();
  asked[1]!.answer();
  expect(await unknown).toBeUndefined();
  const known = [ask(), ask(new AbortController().signal)];
  asked[2]!.answer("P4D/1");
  expect(await Promise.all(known)).toEqual([false, false]);
  expect(await ask()).toBe(false);
  expect(asked).toHaveLength(3);
});

test("each side of a mapping keeps its own encoding", () => {
  const line = '"//depot/東 京/..." //büro/...';
  expect(encodeField("View0", line, page)).toEqual(
    new Uint8Array(Buffer.concat([utf8('"//depot/東 京/..."'), latin(" //büro/...")])),
  );
});

test("a submit's description is sent as UTF-8, and its files in the code page", () => {
  const sent = encodeArguments("submit", ["-d", "Ã©", "//depot/é"], page);
  expect(sent.map((bytes) => new Uint8Array(bytes))).toEqual([
    latin("-d"),
    utf8("Ã©"),
    latin("//depot/é"),
  ]);
});
