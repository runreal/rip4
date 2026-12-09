import { randomUUID } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, parse } from "node:path";
import type { Listing } from "../shared/api.ts";
import type { PathPick } from "./platform.ts";

/** The most entries one folder lists; the rest are counted as truncated. */
export const BROWSE_LIMIT = 2000;
const CERTIFICATES = new Set([".pem", ".crt", ".cer"]);

/**
 * One path pick, browsed in the page. The page receives the folder it is in
 * (to show), and an opaque handle per entry; it sends handles back, never a
 * path. Handles are valid only for the latest listing. A workspace-root pick
 * chooses folders; a certificate pick chooses files, listing likely ones first.
 */
export class Browser {
  #handles = new Map<string, { path: string; folder: boolean }>();
  constructor(
    private readonly kind: PathPick,
    private readonly home: string,
  ) {}

  async list(folder: string): Promise<Listing> {
    const start = folder ? this.#entry(folder) : { path: this.home, folder: true };
    if (!start.folder) throw new Error("Choose a folder to open");
    const path = await realpath(start.path);
    const items = await readdir(path, { withFileTypes: true });
    const entries: { path: string; name: string; folder: boolean }[] = [];
    for (const item of items) {
      if (item.name.startsWith(".")) continue;
      let folder = item.isDirectory();
      if (item.isSymbolicLink())
        folder = await stat(join(path, item.name)).then(
          (info) => info.isDirectory(),
          () => false,
        );
      if (!folder && this.kind === "workspace-root") continue;
      entries.push({ path: join(path, item.name), name: item.name, folder });
    }
    entries.sort(
      (a, b) =>
        Number(b.folder) - Number(a.folder) ||
        Number(this.#likely(b.name)) - Number(this.#likely(a.name)) ||
        a.name.localeCompare(b.name),
    );
    this.#handles = new Map();
    const handle = (path: string, folder: boolean) => {
      const id = randomUUID();
      this.#handles.set(id, { path, folder });
      return id;
    };
    const root = parse(path).root === path;
    return {
      path,
      here: handle(path, true),
      ...(root ? {} : { parent: handle(dirname(path), true) }),
      entries: entries.slice(0, BROWSE_LIMIT).map((entry) => ({
        id: handle(entry.path, entry.folder),
        name: entry.name,
        folder: entry.folder,
      })),
      truncated: entries.length > BROWSE_LIMIT,
    };
  }

  /** The path of a handle from the latest listing, if it is the kind this pick chooses. */
  choose(id: string): string {
    const entry = this.#entry(id);
    if (entry.folder !== (this.kind === "workspace-root"))
      throw new Error(this.kind === "workspace-root" ? "Choose a folder" : "Choose a file");
    return entry.path;
  }

  #likely(name: string) {
    return this.kind === "swarm-ca" && CERTIFICATES.has(extname(name).toLowerCase());
  }

  #entry(id: string) {
    const entry = this.#handles.get(id);
    if (!entry) throw new Error("That entry is no longer listed");
    return entry;
  }
}
