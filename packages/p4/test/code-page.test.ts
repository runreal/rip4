import { expect, test } from "vite-plus/test";
import {
  MarshalDecoder,
  encodeField,
  encodeMarshal,
  rawBytes,
  setField,
  windowsCodePage,
  type TaggedRecord,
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
  [936, "中文€", [0xd6, 0xd0, 0xce, 0xc4, 0x80]],
  [949, "한글", [0xc7, 0xd1, 0xb1, 0xdb]],
  [950, "十中", [0xa4, 0x51, 0xa4, 0xa4]],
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
