// A non-Unicode Perforce server stores names as plain bytes. On Windows, p4.exe,
// P4V and P4API read and write them in the system's ANSI code page: a file named
// `é` on disk is the byte E9 to the server, not UTF-8.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { CommandArg, Output } from "./transport.ts";

export interface CodePage {
  /** Its Windows number, such as 1252. */
  readonly number: number;
  /** Undefined when the bytes are not valid in this code page. */
  decode(bytes: Uint8Array): string | undefined;
  /** Undefined when a character does not exist in this code page. */
  encode(text: string): Uint8Array | undefined;
}

const DOUBLE_BYTE: Readonly<Record<number, string>> = {
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
};
const singleByte = (number: number) =>
  number === 874 || (number >= 1250 && number <= 1258) ? `windows-${number}` : undefined;

type Add = (character: string, ...code: number[]) => void;

/**
 * Whether Windows reads this double-byte code as the platform's decoder does, and
 * writes the character back as the same code (compared with MultiByteToWideChar and
 * WideCharToMultiByte). Names with an excluded code keep their exact bytes.
 */
function isShared(number: number, lead: number, trail: number): boolean {
  const code = lead * 256 + trail;
  // NEC's copies of the IBM characters, which Windows writes at FAxx.
  if (number === 932) return lead !== 0xed && lead !== 0xee;
  // GB 18030 characters that Windows leaves private.
  if (number === 936)
    return !(
      (lead === 0xfe && trail >= 0x50) ||
      code === 0xa2e3 ||
      code === 0xa3a0 ||
      (code >= 0xa6d9 && code <= 0xa6df) ||
      [0xa6ec, 0xa6ed, 0xa6f3, 0xa8bc, 0xa8bf].includes(code) ||
      (code >= 0xa989 && code <= 0xa995)
    );
  // Second codes of box drawings and numerals.
  if (number === 950)
    return !((code >= 0xa2a4 && code <= 0xa2a7) || code === 0xa2cc || code === 0xa2ce);
  return true;
}

/** Unified Hangul Code: the syllables that EUC-KR lacks fill the codes around it, in order. */
function addHangul(add: Add, known: { has(character: string): boolean }): void {
  const missing: string[] = [];
  for (let code = 0xac00; code <= 0xd7a3; code++) {
    const character = String.fromCharCode(code);
    if (!known.has(character)) missing.push(character);
  }
  let at = 0;
  for (let lead = 0x81; lead <= 0xc6; lead++)
    for (let trail = 0x41; trail <= (lead <= 0xa0 ? 0xfe : 0xa0); trail++) {
      if ((trail > 0x5a && trail < 0x61) || (trail > 0x7a && trail < 0x81)) continue;
      if (at < missing.length) add(missing[at++]!, lead, trail);
    }
  add("€", 0xa2, 0xe6);
  add("®", 0xa2, 0xe7);
}

function buildTables(number: number, label: string) {
  const decoder = new TextDecoder(label, { fatal: true });
  const characters = new Map<number, string>();
  const codes = new Map<string, readonly number[]>();
  const add: Add = (character, ...code) => {
    characters.set(code.length === 1 ? code[0]! : code[0]! * 256 + code[1]!, character);
    // Of two codes for one character, Windows writes the first.
    if (!codes.has(character)) codes.set(character, code);
  };
  const addDecoded = (...code: number[]) => {
    try {
      const text = decoder.decode(Uint8Array.from(code));
      if ([...text].length === 1 && !/[\ue000-\uf8ff]/.test(text)) add(text, ...code);
    } catch {
      // Not a character in this code page.
    }
  };
  for (let byte = 0; byte < 0x80; byte++) add(String.fromCharCode(byte), byte);
  if (!DOUBLE_BYTE[number]) {
    for (let byte = 0x80; byte < 0x100; byte++) addDecoded(byte);
    return { characters, codes };
  }
  if (number === 932) for (let byte = 0xa1; byte < 0xe0; byte++) addDecoded(byte);
  if (number === 936) add("€", 0x80);
  for (let lead = 0x81; lead < 0xff; lead++)
    for (let trail = 0x40; trail < 0xff; trail++)
      if (isShared(number, lead, trail)) addDecoded(lead, trail);
  if (number === 949) addHangul(add, codes);
  return { characters, codes };
}

const pages = new Map<number, CodePage | undefined>();

/** The code page with this Windows number, or undefined for UTF-8 and unknown ones. */
export function windowsCodePage(number: number): CodePage | undefined {
  if (pages.has(number)) return pages.get(number);
  const label = DOUBLE_BYTE[number] ?? singleByte(number);
  // Built on first use: most connections only ever see ASCII.
  let tables: ReturnType<typeof buildTables> | undefined;
  const load = () => (tables ??= buildTables(number, label!));
  const page: CodePage = {
    number,
    decode(bytes) {
      const { characters } = load();
      let text = "";
      for (let at = 0; at < bytes.length; at++) {
        const byte = bytes[at]!;
        let character = characters.get(byte);
        if (character === undefined && at + 1 < bytes.length)
          character = characters.get(byte * 256 + bytes[++at]!);
        if (character === undefined) return undefined;
        text += character;
      }
      return text;
    },
    encode(text) {
      const { codes } = load();
      const bytes: number[] = [];
      for (const character of text) {
        const code = codes.get(character);
        if (!code) return undefined;
        bytes.push(...code);
      }
      return Uint8Array.from(bytes);
    },
  };
  pages.set(number, label ? page : undefined);
  return pages.get(number);
}

let system: { page: CodePage | undefined } | undefined;
/** The code page of this Windows system; undefined elsewhere and where it is UTF-8. */
export function systemCodePage(): CodePage | undefined {
  if (process.platform !== "win32") return undefined;
  if (system) return system.page;
  let output = "";
  try {
    output = execFileSync(
      join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"),
      ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "ACP"],
      { encoding: "utf8", windowsHide: true, timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    // Without it, names are read as UTF-8, as on other systems.
  }
  system = { page: windowsCodePage(Number(/\sACP\s+REG_SZ\s+(\d+)/.exec(output)?.[1])) };
  return system.page;
}

/**
 * The code page of a connection's names. Only a non-Unicode server uses it, and
 * a charset setting cannot tell: an unset one may come from P4CONFIG, or be
 * chosen by P4 for a Unicode server. `isUnicode` asks the server.
 */
export async function connectionCodePage(
  charset: string | undefined,
  isUnicode: () => Promise<boolean | undefined>,
): Promise<CodePage | undefined> {
  // A non-Unicode server refuses clients that name another charset.
  if (charset && !/^(?:none|auto)$/i.test(charset)) return undefined;
  const page = systemCodePage();
  return page && (await isUnicode()) === false ? page : undefined;
}

interface Question {
  answer: Promise<boolean | undefined>;
  controller: AbortController;
  waiting: number;
}
/** Asks each server once whether it is in Unicode mode. */
export class UnicodeModes {
  private readonly known = new Map<string, boolean>();
  private readonly asking = new Map<string, Question>();

  /**
   * `info` runs `info -s`. Callers with the same `queue` share it while it runs,
   * and the last one to give up cancels it. No answer is not remembered.
   */
  async get(
    server: string,
    queue: string,
    signal: AbortSignal | undefined,
    info: (signal: AbortSignal) => AsyncIterable<Output>,
  ): Promise<boolean | undefined> {
    signal?.throwIfAborted();
    if (this.known.has(server)) return this.known.get(server);
    const key = JSON.stringify([server, queue]);
    let question = this.asking.get(key);
    if (!question) {
      const controller = new AbortController();
      const created: Question = {
        controller,
        waiting: 0,
        answer: this.read(server, info(controller.signal), controller.signal).finally(() => {
          if (this.asking.get(key) === created) this.asking.delete(key);
        }),
      };
      question = created;
      this.asking.set(key, question);
    }
    const { answer, controller } = question;
    question.waiting++;
    let abort: (() => void) | undefined;
    try {
      if (!signal) return await answer;
      const aborted = new Promise<never>((_ok, fail) => {
        abort = () => fail(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      return await Promise.race([answer, aborted]);
    } finally {
      if (abort) signal?.removeEventListener("abort", abort);
      if (--question.waiting === 0 && this.asking.get(key) === question) {
        this.asking.delete(key);
        answer.catch(() => {});
        controller.abort();
      }
    }
  }

  private async read(
    server: string,
    info: AsyncIterable<Output>,
    signal: AbortSignal,
  ): Promise<boolean | undefined> {
    let unicode: boolean | undefined;
    for await (const output of info)
      if (output.kind === "stat" && output.record.serverVersion !== undefined)
        unicode = output.record.unicode === "enabled";
    if (unicode !== undefined && !signal.aborted) this.known.set(server, unicode);
    return unicode;
  }
}

const strict = new TextDecoder("utf-8", { fatal: true });
const lossy = new TextDecoder("utf-8");
const encoder = new TextEncoder();

/** Free text: other clients write it as UTF-8, stock Windows ones do not. */
export function decodeText(bytes: Uint8Array, page?: CodePage): string {
  try {
    return strict.decode(bytes);
  } catch {
    return page?.decode(bytes) ?? lossy.decode(bytes);
  }
}

/** Depot, client and local paths, also as view lines. */
const PATH = /^[-+&"]*(?:\/\/[^ \t\r\n/]|[A-Za-z]:[\\/]|\\\\[^ \t\r\n\\])/;
/** Names that P4 also takes as arguments and settings, in forms and in tagged output. */
const NAME =
  /^(?:client(?:name|root|host|stream)?|user(?:name|s)?|owners?|host|root|altroots|(?:base)?stream|parent|view|files|paths|remapped|ignored|label|branch|depot|(?:sub)?groups?|jobs?|other(?:open|lock)|actionowner|modifiedby|appliesto)\d*$/i;
const isName = (key: string, start: string) =>
  !/^desc/i.test(key) && (NAME.test(key) || PATH.test(start));

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);
export const isAscii = (bytes: Uint8Array) => bytes.every((byte) => byte < 0x80);

/** One value of a record. `exact` says that `encodeField` gives the same bytes back. */
export function decodeField(
  key: string,
  bytes: Uint8Array,
  page?: CodePage,
): { text: string; exact: boolean } {
  // Names never go through UTF-8 here: one that happens to be valid UTF-8 still
  // has its code page spelling on disk.
  const named =
    page && !isAscii(bytes) && isName(key, String.fromCharCode(...bytes.subarray(0, 8)));
  if (named) {
    const text = page.decode(bytes);
    const back = text === undefined ? undefined : page.encode(text);
    if (text !== undefined && back && sameBytes(back, bytes)) return { text, exact: true };
  }
  try {
    return { text: strict.decode(bytes), exact: !named };
  } catch {
    return { text: named ? lossy.decode(bytes) : decodeText(bytes, page), exact: false };
  }
}

/** Whether a form has values whose bytes depend on the code page. */
export const needsCodePage = (form: Readonly<Record<string, string>>): boolean =>
  Object.entries(form).some(([key, text]) => /[^\0-\x7f]/.test(text) && isName(key, text));

/** Fields whose lines hold several names, each with its own encoding. */
const MAPPING = /^(?:view|paths|remapped)\d*$/i;
/** One value of a form. */
export function encodeField(key: string, text: string, page?: CodePage): Uint8Array {
  if (!page || !isName(key, text)) return encoder.encode(text);
  const whole = page.encode(text);
  if (whole) return whole;
  // One side of a mapping may not exist in the code page; the other still has its name there.
  const parts = MAPPING.test(key) ? text.match(/(?:"[^"]*"|[^\s"])+|\s+|"/g) : null;
  if (!parts) return encoder.encode(text);
  return new Uint8Array(Buffer.concat(parts.map((part) => encodeArgument(part, page))));
}

/** A command argument, which p4.exe also reads in the code page. */
export const encodeArgument = (text: string, page?: CodePage): Uint8Array =>
  page?.encode(text) ?? encoder.encode(text);

/** A command's arguments, with a submit's description as UTF-8 like those in forms. */
export const encodeArguments = (
  command: string,
  args: readonly CommandArg[],
  page?: CodePage,
): Uint8Array[] =>
  args.map((arg, at) =>
    typeof arg !== "string"
      ? arg
      : encodeArgument(arg, command === "submit" && args[at - 1] === "-d" ? undefined : page),
  );
