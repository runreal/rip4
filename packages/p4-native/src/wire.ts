// Private, versioned binary framing. Control metadata is UTF-8 JSON; vendor
// output records and prompt replies remain bytes, with no JSON/base64 copy.
import {
  decodeField,
  P4ConnectionError,
  setField,
  type CodePage,
  type CommandArg,
  type Output,
  type TaggedRecord,
} from "@rip4/p4";

export const VERSION = 4;
export const MAX_BODY = 16 * 1024 * 1024;
export const MAX_CONTROL = 256 * 1024;
const HEADER = 9;
export const Kind = {
  Hello: 1,
  Run: 2,
  Credit: 3,
  Cancel: 4,
  Answer: 5,
  Output: 6,
  Prompt: 7,
  Done: 8,
  /** JSON `RequestFailure`. */
  Error: 9,
  /** Host to client: a manual merge decision is needed (JSON `MergeFiles`). */
  Merge: 10,
} as const;
export type Kind = (typeof Kind)[keyof typeof Kind];
/** Why a request failed; `lost` says that there is no connection (`P4ConnectionError.during`). */
export interface RequestFailure {
  message: string;
  lost?: P4ConnectionError["during"];
}
export const requestFailure = (error: unknown): RequestFailure => ({
  message: (error as Error).message,
  ...(error instanceof P4ConnectionError ? { lost: error.during } : {}),
});
export function requestError(body: Uint8Array): Error {
  const value = parseJson(body) as RequestFailure | null;
  if (
    typeof value?.message !== "string" ||
    (value.lost !== undefined && value.lost !== "connect" && value.lost !== "command")
  )
    throw new Error("invalid rip4 host error");
  return value.lost ? new P4ConnectionError(value.lost, value.message) : new Error(value.message);
}
export interface Frame {
  kind: Kind;
  id: number;
  body: Buffer;
}

export function frame(kind: Kind, id = 0, body: Uint8Array = Buffer.alloc(0)): Buffer {
  if (body.length > MAX_BODY) throw new Error("rip4 host frame too large");
  const data = Buffer.allocUnsafe(HEADER + body.length);
  data.writeUInt32LE(body.length, 0);
  data[4] = kind;
  data.writeUInt32LE(id, 5);
  data.set(body, HEADER);
  return data;
}

export class FrameReader {
  private partial: Buffer = Buffer.allocUnsafe(HEADER);
  private at = 0;
  private body: Buffer | undefined;
  private kind = 0;
  private id = 0;

  *push(chunk: Buffer): Generator<Frame> {
    let at = 0;
    while (at < chunk.length) {
      if (!this.body) {
        const take = Math.min(chunk.length - at, HEADER - this.at);
        chunk.copy(this.partial, this.at, at, at + take);
        at += take;
        this.at += take;
        if (this.at < HEADER) break;
        const size = this.partial.readUInt32LE(0);
        this.kind = this.partial[4]!;
        this.id = this.partial.readUInt32LE(5);
        if (
          this.kind < Kind.Hello ||
          this.kind > Kind.Merge ||
          size > (this.kind === Kind.Output ? MAX_BODY : MAX_CONTROL)
        )
          throw new Error("invalid rip4 host frame header");
        this.body = Buffer.allocUnsafe(size);
        this.at = 0;
      }
      const take = Math.min(chunk.length - at, this.body.length - this.at);
      chunk.copy(this.body, this.at, at, at + take);
      this.at += take;
      at += take;
      if (this.at === this.body.length) {
        const value: Frame = { kind: this.kind as Kind, id: this.id, body: this.body };
        this.body = undefined;
        this.at = 0;
        yield value;
      }
    }
  }

  finish(): void {
    if (this.body || this.at) throw new Error("truncated rip4 host frame");
  }
}

export const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const json = (value: unknown) => Buffer.from(JSON.stringify(value));
export const parseJson = (data: Uint8Array): unknown => JSON.parse(utf8.decode(data));
export const packArgs = (args: readonly CommandArg[]) =>
  args.map((arg) => (typeof arg === "string" ? arg : [Buffer.from(arg).toString("base64")]));
export function unpackArgs(value: unknown): CommandArg[] {
  if (!Array.isArray(value)) throw new Error("invalid rip4 host arguments");
  return value.map((arg) => {
    if (typeof arg === "string") return arg;
    if (Array.isArray(arg) && arg.length === 1 && typeof arg[0] === "string")
      return Buffer.from(arg[0], "base64");
    throw new Error("invalid rip4 host argument");
  });
}

function isAscii(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (buf[i]! >= 0x80) return false;
  }
  return true;
}

export function* outputs(body: Buffer, page?: CodePage): Generator<Output> {
  let at = 0;
  const len = body.length;
  const u32 = () => {
    const n =
      (body[at]! | (body[at + 1]! << 8) | (body[at + 2]! << 16) | (body[at + 3]! << 24)) >>> 0;
    at += 4;
    return n;
  };
  const u64 = () => {
    const n = Number(body.readBigUInt64LE(at));
    at += 8;
    return n;
  };
  const bytes = () => {
    const size = u32();
    if (size > len - at) throw new Error("truncated rip4 host output");
    const data = body.subarray(at, at + size);
    at += size;
    return data;
  };
  // The `data` field of `p4 -G`: a message that starts with a path spells it as records do.
  const message = (data: Uint8Array) => decodeField("data", data, page).text;
  while (at < len) {
    const kind = body[at++];
    switch (kind) {
      case 1: {
        // Keys are server-controlled: no prototype, so `__proto__` or
        // `constructor` are ordinary fields and absent keys read as undefined.
        const record: TaggedRecord = Object.create(null);
        for (let n = u32(); n > 0; n--) {
          const kSize = u32();
          if (kSize > len - at) throw new Error("truncated rip4 host output");
          const kStart = at;
          const kEnd = at + kSize;
          at = kEnd;
          const key = isAscii(body, kStart, kEnd)
            ? body.toString("latin1", kStart, kEnd)
            : utf8.decode(body.subarray(kStart, kEnd));

          const vSize = u32();
          if (vSize > len - at) throw new Error("truncated rip4 host output");
          const vStart = at;
          const vEnd = at + vSize;
          at = vEnd;
          if (isAscii(body, vStart, vEnd)) {
            record[key] = body.toString("latin1", vStart, vEnd);
          } else {
            setField(record, key, body.subarray(vStart, vEnd), page);
          }
        }
        yield { kind: "stat", record };
        break;
      }
      case 2:
        yield { kind: "info", level: u32(), text: message(bytes()) };
        break;
      case 3: {
        const severity = u32(),
          generic = u32(),
          count = u32();
        if (count > (body.length - at) / 4) throw new Error("truncated rip4 host output");
        const ids = Array.from({ length: count }, u32);
        yield {
          kind: "message",
          severity,
          generic,
          ...(ids[0] ? { id: ids[0] } : {}),
          ...(ids.length > 1 ? { ids: Object.freeze(ids) } : {}),
          text: message(bytes()).replace(/\r?\n$/, ""),
        };
        break;
      }
      case 4:
      case 5:
        yield { kind: kind === 4 ? "text" : "binary", data: new Uint8Array(bytes()) };
        break;
      case 6: {
        const unit = u32() === 1 ? "files" : "bytes";
        const done = u64(),
          total = u64(),
          finished = u32() !== 0,
          description = message(bytes());
        yield { kind: "progress", unit, done, ...(total ? { total } : {}), finished, description };
        break;
      }
      default:
        throw new Error("invalid rip4 host output kind");
    }
  }
}
