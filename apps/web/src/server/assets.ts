import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

/**
 * The page's Content-Security-Policy. It is sent as a response header with
 * every asset, so module workers (which do not inherit the page's meta tag) run
 * under it too; index.html carries the same text as a meta tag, which a test
 * keeps equal. `connect-src 'self'` covers the API and the socket.
 */
export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'";
/** The header adds what a meta tag cannot carry: no other page may frame this one. */
export const CSP_HEADER = `${CSP}; frame-ancestors 'none'`;

/**
 * The asset a request may read, as a path relative to the built client, or
 * undefined (a 404). Only `index.html` (also served for `/`) and flat, built
 * files under `assets/` with known extensions; never a query, a dot segment or
 * a sub-folder. This is the whole allowlist: the server serves nothing else.
 */
export function assetPath(method: string, pathname: string, search = ""): string | undefined {
  if ((method !== "GET" && method !== "HEAD") || search) return;
  if (pathname === "/" || pathname === "/index.html") return "index.html";
  const match = /^\/assets\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:js|css|wasm|woff2))$/.exec(pathname);
  return match && !match[1]!.includes("..") ? `assets/${match[1]}` : undefined;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};
/** The media type for a path `assetPath` allowed (it allows only these extensions). */
export function contentType(path: string): string {
  return TYPES[extname(path)] ?? "application/octet-stream";
}

/** Where the built client comes from: a folder on disk, or files embedded in the binary. */
export interface Assets {
  /** The bytes of an allowed relative path, or undefined when it is not part of the build. */
  read(path: string): Promise<Uint8Array | undefined>;
}

/** The built client in a folder (`vite build` output). */
export function folderAssets(root: string): Assets {
  return {
    read: (path) => readFile(join(root, path)).catch(() => undefined),
  };
}

/** The built client as a map of relative path to bytes or a lazy reader. */
export function mapAssets(files: ReadonlyMap<string, () => Promise<Uint8Array>>): Assets {
  return {
    read: async (path) => {
      const file = files.get(path);
      return file ? await file() : undefined;
    },
  };
}
