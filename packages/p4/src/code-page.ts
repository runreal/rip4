// A non-Unicode Perforce server stores names as plain bytes. On Windows, p4.exe,
// P4V and P4API read and write them in the system's ANSI code page: a file named
// `é` on disk is the byte E9 to the server, not UTF-8.
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export interface CodePage {
  /** Undefined when the bytes are not valid in this code page. */
  decode(bytes: Uint8Array): string | undefined;
  /** Undefined when a character does not exist in this code page. */
  encode(text: string): Uint8Array | undefined;
}

const ENCODINGS: Readonly<Record<number, string>> = {
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [1250 + i, `windows-${1250 + i}`])),
};

/** Double-byte codes that decode like another code, which is the one Windows writes. */
function isDuplicate(codePage: number, lead: number, trail: number): boolean {
  if (codePage === 932) return lead === 0xed || lead === 0xee;
  if (codePage === 950) return lead < 0xa1 || (lead === 0xa2 && (trail === 0xcc || trail === 0xce));
  return false;
}

/** The code page with this Windows number, or undefined for UTF-8 and unknown ones. */
export function windowsCodePage(number: number): CodePage | undefined {
  const label = ENCODINGS[number];
  if (!label) return undefined;
  const decoder = new TextDecoder(label, { fatal: true });
  const decode = (bytes: Uint8Array) => {
    try {
      return decoder.decode(bytes);
    } catch {
      return undefined;
    }
  };
  let table: Map<string, readonly number[]> | undefined;
  // The platform only encodes UTF-8, so the reverse table comes from the decoder.
  const build = () => {
    const codes = new Map<string, readonly number[]>();
    const add = (...code: number[]) => {
      const text = decode(Uint8Array.from(code));
      if (text !== undefined && [...text].length === 1 && !codes.has(text)) codes.set(text, code);
    };
    for (let byte = 0; byte < 256; byte++) add(byte);
    if (number < 1000 && number !== 874)
      for (let lead = 0x81; lead < 0xff; lead++)
        for (let trail = 0x40; trail < 0xff; trail++)
          if (!isDuplicate(number, lead, trail)) add(lead, trail);
    return codes;
  };
  return {
    decode,
    encode(text) {
      table ??= build();
      const bytes: number[] = [];
      for (const character of text) {
        const code = table.get(character);
        if (!code) return undefined;
        bytes.push(...code);
      }
      return Uint8Array.from(bytes);
    },
  };
}

let system: { page: CodePage | undefined } | undefined;
function systemCodePage(): CodePage | undefined {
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

/** Looks the system's code page up on first use: most connections never need it. */
const lazySystemPage: CodePage = {
  decode: (bytes) => systemCodePage()?.decode(bytes),
  encode: (text) => systemCodePage()?.encode(text),
};

/** The code page P4 uses for this connection's names; undefined when they are UTF-8. */
export function connectionCodePage({
  charset,
  env = process.env,
}: {
  charset?: string | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
}): CodePage | undefined {
  if (process.platform !== "win32" || /^utf/i.test(charset || env.P4CHARSET || ""))
    return undefined;
  return lazySystemPage;
}

const strict = new TextDecoder("utf-8", { fatal: true });
const lossy = new TextDecoder("utf-8");
const encoder = new TextEncoder();

/** Messages and descriptions: other clients write them as UTF-8, stock Windows ones do not. */
export function decodeText(bytes: Uint8Array, page?: CodePage): string {
  try {
    return strict.decode(bytes);
  } catch {
    return page?.decode(bytes) ?? lossy.decode(bytes);
  }
}

/** Depot, client and local paths, also as view lines. */
const PATH = /^[-+&"]*(?:\/\/[^\s/]|[A-Za-z]:[\\/]|\\\\[^\s\\])/;
const isPath = (key: string, start: string) => !/^desc/i.test(key) && PATH.test(start);

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** One value of a record. `exact` says that `encodeField` gives the same bytes back. */
export function decodeField(
  key: string,
  bytes: Uint8Array,
  page?: CodePage,
): { text: string; exact: boolean } {
  // Paths never go through UTF-8 here: one that happens to be valid UTF-8 still
  // has its code page name on disk.
  if (
    page &&
    bytes.some((byte) => byte >= 0x80) &&
    isPath(key, String.fromCharCode(...bytes.subarray(0, 8)))
  ) {
    const text = page.decode(bytes);
    const back = text === undefined ? undefined : page.encode(text);
    if (text !== undefined && back && sameBytes(back, bytes)) return { text, exact: true };
    try {
      return { text: strict.decode(bytes), exact: false };
    } catch {
      return { text: lossy.decode(bytes), exact: false };
    }
  }
  try {
    return { text: strict.decode(bytes), exact: true };
  } catch {
    return { text: decodeText(bytes, page), exact: false };
  }
}

/** One value of a form. */
export const encodeField = (key: string, text: string, page?: CodePage): Uint8Array =>
  (isPath(key, text) ? page?.encode(text) : undefined) ?? encoder.encode(text);

/** A command argument, which p4.exe also reads in the code page. */
export const encodeArgument = (text: string, page?: CodePage): Uint8Array =>
  page?.encode(text) ?? encoder.encode(text);
