/**
 * Activity text without absolute local paths. P4API's progress names the local
 * file it is transferring (`ClientProgress::Description`, observed on
 * 2026.1/3141402 as the absolute path under the workspace root during a
 * submit), and a server line can quote one. A front end that shows activity in
 * a narrow footer, or must not reveal the local file system to its window,
 * shows a path relative to the workspace root, or only its last part.
 */
import type { Progress } from "@rip4/p4";

const SLASH = /[\\/]+/;
const absolute = (path: string) => /^(\/(?!\/)|[A-Za-z]:[\\/]|\\\\)/.test(path);
const trimmed = (root: string) => root.replace(/[\\/]+$/, "");

/**
 * A local path as activity shows it: relative to `root` when it is inside it,
 * else `…/` and its last part. Anything that is not an absolute local path
 * (a depot path, a relative name) is returned unchanged.
 */
export function displayLocalPath(path: string, root?: string): string {
  if (!absolute(path)) return path;
  const base = root ? trimmed(root) : "";
  if (base && absolute(base)) {
    // Drive letters compare without case; POSIX roots exactly.
    const drive = /^[A-Za-z]:/.test(base);
    const head = path.slice(0, base.length);
    const next = path.charAt(base.length);
    const same = drive ? head.toLowerCase() === base.toLowerCase() : head === base;
    if (same && (next === "/" || next === "\\")) {
      const inside = path.slice(base.length + 1).replace(/\\/g, "/");
      if (inside) return inside;
    }
  }
  const last = path.split(SLASH).filter(Boolean).at(-1);
  return last ? `…/${last}` : "…";
}

/** `text` with every absolute local path in it shown as `displayLocalPath` does. */
export function withoutLocalPaths(text: string, root?: string): string {
  return text.replace(
    /(^|[\s'"(=])((?:\/(?!\/)|[A-Za-z]:[\\/])[^\s'"()]*)/g,
    (_, before: string, path: string) => before + displayLocalPath(path, root),
  );
}

/** One line for an operation's progress: what it is working on, without local paths. */
export function progressText(progress: Progress, root?: string): string {
  return withoutLocalPaths(progress.description.trim(), root);
}
