import { expect, test } from "vite-plus/test";
import { encodeMarshal, MarshalDecoder, rawBytes } from "../src/index.ts";

test("round-trips records and tolerates arbitrary chunk boundaries", () => {
  const a = encodeMarshal({ code: "stat", depotFile: "//depot/a b.txt", rev: "3" });
  const b = encodeMarshal({ code: "info", data: "" });
  const stream = new Uint8Array([...a, ...b]);
  for (let split = 0; split <= stream.length; split++) {
    const decoder = new MarshalDecoder();
    const records = [
      ...decoder.push(stream.subarray(0, split)),
      ...decoder.push(stream.subarray(split)),
    ];
    expect(records.map((record) => record.fields)).toEqual([
      { code: "stat", depotFile: "//depot/a b.txt", rev: "3" },
      { code: "info", data: "" },
    ]);
    expect(decoder.pending).toBe(0);
  }
});

test("decodes integers and keeps non-UTF-8 values recoverable", () => {
  // {s"severity" i 3, s"depotFile" s <latin-1 bytes>}
  const key = (text: string) => [0x73, text.length, 0, 0, 0, ...new TextEncoder().encode(text)];
  const bytes = Uint8Array.from([
    0x7b,
    ...key("severity"),
    0x69,
    3,
    0,
    0,
    0,
    ...key("depotFile"),
    0x73,
    3,
    0,
    0,
    0,
    0x2f,
    0xe9,
    0x2e,
    0x30,
  ]);
  const [record] = new MarshalDecoder().push(bytes);
  expect(record!.ints.severity).toBe(3);
  expect(record!.fields.depotFile).toBe("/�.");
  expect(rawBytes(record!.fields, "depotFile")).toEqual(Uint8Array.from([0x2f, 0xe9, 0x2e]));
});

test("records have no prototype, so server keys are plain fields", () => {
  const fields: Record<string, string> = Object.create(null);
  Object.assign(fields, { code: "stat", constructor: "c" });
  Object.defineProperty(fields, "__proto__", { value: "p", enumerable: true });
  const [record] = [...new MarshalDecoder().push(encodeMarshal(fields))];
  expect(Object.getPrototypeOf(record!.fields)).toBeNull();
  expect(Object.keys(record!.fields)).toEqual(["code", "constructor", "__proto__"]);
  expect(record!.fields["__proto__"]).toBe("p");
  expect(record!.fields.toString).toBeUndefined();
});
