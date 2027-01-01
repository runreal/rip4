import { expect, test } from "vite-plus/test";
import {
  P4ConnectionError,
  MarshalDecoder,
  encodeMarshal,
  rawBytes,
  windowsCodePage,
} from "@rip4/p4";
import { encodeForm } from "../src/form.ts";
import {
  FrameReader,
  Kind,
  MAX_BODY,
  frame,
  json,
  outputs,
  requestError,
  requestFailure,
} from "../src/wire.ts";

test("binary frames are independent of pipe chunk boundaries", () => {
  const bytes = Buffer.concat([
    frame(Kind.Hello, 0, Buffer.from([2, 0, 0, 0])),
    frame(Kind.Output, 9, Buffer.from([1, 255, 0])),
    frame(Kind.Done, 9),
  ]);
  const parser = new FrameReader();
  const decoded = [];
  for (const byte of bytes) decoded.push(...parser.push(Buffer.from([byte])));
  parser.finish();
  expect(decoded.map(({ kind, id, body }) => [kind, id, [...body]])).toEqual([
    [Kind.Hello, 0, [2, 0, 0, 0]],
    [Kind.Output, 9, [1, 255, 0]],
    [Kind.Done, 9, []],
  ]);
});

test("a failed request says whether the connection was lost", () => {
  for (const error of [
    new Error("no"),
    new P4ConnectionError("connect", "none"),
    new P4ConnectionError("command", "lost"),
  ])
    expect(requestError(json(requestFailure(error)))).toStrictEqual(error);
  for (const body of [null, {}, { message: "no", lost: "other" }])
    expect(() => requestError(json(body))).toThrow("invalid rip4 host error");
});

test("malformed or truncated frames do not grow an unbounded buffer", () => {
  const bytes = frame(Kind.Output, 1, Buffer.from([5]));
  bytes.writeUInt32LE(MAX_BODY + 1);
  expect(() => [...new FrameReader().push(bytes)]).toThrow("invalid rip4 host frame");
  const reader = new FrameReader();
  expect([...reader.push(frame(Kind.Done, 1).subarray(0, 5))]).toEqual([]);
  expect(() => reader.finish()).toThrow("truncated");
  expect(() => [...outputs(Buffer.from([250]))]).toThrow("output kind");
});

test("tagged values round-trip without decoding away invalid UTF-8", () => {
  const record = Buffer.from([1, 1, 0, 0, 0, 1, 0, 0, 0, 120, 1, 0, 0, 0, 255]);
  const [output] = [...outputs(record)];
  expect(output?.kind).toBe("stat");
  if (output?.kind !== "stat") throw new Error("expected stat");
  expect(output.record.x).toBe("�");
  expect(rawBytes(output.record, "x")).toEqual(Uint8Array.of(255));
});

test("tagged records have no prototype, so server keys are plain fields", () => {
  const field = (text: string) => {
    const bytes = Buffer.from(text);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(bytes.length);
    return [length, bytes];
  };
  const record = Buffer.concat([
    Buffer.from([1, 2, 0, 0, 0]),
    ...field("__proto__"),
    ...field("p"),
    ...field("constructor"),
    ...field("c"),
  ]);
  const [output] = [...outputs(record)];
  if (output?.kind !== "stat") throw new Error("expected stat");
  expect(Object.getPrototypeOf(output.record)).toBeNull();
  expect(Object.keys(output.record)).toEqual(["__proto__", "constructor"]);
  expect(output.record["__proto__"]).toBe("p");
  expect(output.record.toString).toBeUndefined();
});

test("a text field is encoded as a whole, as `p4 -G` input is", () => {
  const page = windowsCodePage(1252);
  const form = { Note: "before\n//depot/é", View0: "//depot/é //é", View1: "//b //b" };
  expect(encodeForm(form, page).toString("latin1")).toBe(
    `Note:\n\tbefore\n\t${Buffer.from("//depot/é").toString("latin1")}\n\nView:\n\t//depot/é //é\n\t//b //b\n`,
  );
  const [record] = new MarshalDecoder(page).push(encodeMarshal(form, page));
  expect(record!.fields).toEqual(form);
});
