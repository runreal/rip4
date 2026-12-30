// Codec for the subset of Python's marshal format that `p4 -G` emits and
// accepts: a stream of dictionaries whose keys are byte strings and whose values
// are byte strings or 32-bit integers. The format is documented by Python
// (Lib/marshal) and by the `-G` global option; nothing here is Perforce-specific.
import { encodeField, type CodePage } from "./code-page.ts";
import { setField, type TaggedRecord } from "./transport.ts";

const DICT = 0x7b; // '{'
const END = 0x30; // '0' (TYPE_NULL terminates a dict)
const STRING = 0x73; // 's'
const INT = 0x69; // 'i'

export type MarshalRecord = {
  fields: TaggedRecord;
  ints: Record<string, number>;
  bytes: Record<string, Uint8Array>;
};

/** Incremental decoder: push chunks, receive complete records. */
export class MarshalDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  /** May be set later: it only matters for values that are not ASCII. */
  page: CodePage | undefined;

  constructor(page?: CodePage) {
    this.page = page;
  }

  push(chunk: Uint8Array): MarshalRecord[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    const records: MarshalRecord[] = [];
    let offset = 0;
    for (;;) {
      const parsed = this.tryRecord(offset);
      if (!parsed) break;
      records.push(parsed.record);
      offset = parsed.next;
    }
    if (this.buffer.length - offset > 16 * 1024 * 1024)
      throw new Error("p4 marshal record exceeds 16 MiB");
    this.buffer = this.buffer.subarray(offset);
    return records;
  }

  /** Bytes that never formed a complete record (non-zero means truncated output). */
  get pending(): number {
    return this.buffer.length;
  }

  private tryRecord(start: number): { record: MarshalRecord; next: number } | undefined {
    const data = this.buffer;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let at = start;
    if (at >= data.length) return undefined;
    if (data[at] !== DICT)
      throw new Error(`marshal: expected dict at ${at}, got 0x${data[at]!.toString(16)}`);
    at += 1;
    // Keys are server-controlled: records have no prototype.
    const record: MarshalRecord = {
      fields: Object.create(null),
      ints: Object.create(null),
      bytes: Object.create(null),
    };
    const readString = (): Uint8Array | undefined => {
      if (at + 5 > data.length) return undefined;
      const length = view.getUint32(at + 1, true);
      if (at + 5 + length > data.length) return undefined;
      const value = data.subarray(at + 5, at + 5 + length);
      at += 5 + length;
      return value;
    };
    for (;;) {
      if (at >= data.length) return undefined;
      if (data[at] === END) return { record, next: at + 1 };
      if (data[at] !== STRING)
        throw new Error(`marshal: unsupported key type 0x${data[at]!.toString(16)}`);
      const keyBytes = readString();
      if (!keyBytes) return undefined;
      const key = new TextDecoder().decode(keyBytes);
      if (at >= data.length) return undefined;
      if (data[at] === STRING) {
        const value = readString();
        if (!value) return undefined;
        // `data` of text/binary records is payload, not a field: keep it as bytes.
        if (key === "data") record.bytes[key] = value.slice();
        setField(record.fields, key, value, this.page);
      } else if (data[at] === INT) {
        if (at + 5 > data.length) return undefined;
        record.ints[key] = view.getInt32(at + 1, true);
        at += 5;
      } else {
        throw new Error(`marshal: unsupported value type 0x${data[at]!.toString(16)} for ${key}`);
      }
    }
  }
}

/** Encodes one dictionary of string fields, as read by `p4 -G <spec> -i`. */
export function encodeMarshal(fields: TaggedRecord, page?: CodePage): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [Uint8Array.of(DICT)];
  const pushString = (bytes: Uint8Array) => {
    const header = new Uint8Array(5);
    header[0] = STRING;
    new DataView(header.buffer).setUint32(1, bytes.length, true);
    parts.push(header, bytes);
  };
  for (const [key, value] of Object.entries(fields)) {
    pushString(encoder.encode(key));
    pushString(encodeField(key, value, page));
  }
  parts.push(Uint8Array.of(END));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
