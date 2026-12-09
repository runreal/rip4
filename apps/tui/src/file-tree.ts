import type { ReviewFile } from "@rip4/core";

export interface FileTreeDirRow {
  readonly kind: "dir";
  readonly dirPath: string;
  readonly label: string;
  readonly depth: number;
  readonly fileCount: number;
  readonly reviewedCount: number;
  readonly collapsed: boolean;
  readonly parentIndex: number;
}

export interface FileTreeFileRow {
  readonly kind: "file";
  readonly file: ReviewFile;
  readonly fileIndex: number;
  readonly label: string;
  readonly depth: number;
  readonly parentIndex: number;
}

export type FileTreeRow = FileTreeDirRow | FileTreeFileRow;

export interface FileTreeModel {
  readonly rows: readonly FileTreeRow[];
  readonly fileKeyToRowIndex: ReadonlyMap<string, number>;
  readonly visibleFileCount: number;
  readonly totalFileCount: number;
}

interface TrieNode {
  name: string;
  fullPath: string;
  dirs: Map<string, TrieNode>;
  files: { file: ReviewFile; fileIndex: number; name: string; reviewed: boolean }[];
  fileCount: number;
  reviewedCount: number;
}

/** Split a Perforce depot path like `//depot/main/a/b.cpp` into directory segments + filename. */
function splitDepotPath(path: string): { dirs: string[]; name: string } {
  const isDepot = path.startsWith("//");
  const trimmed = isDepot ? path.slice(2) : path.replace(/^\/+/, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0) return { dirs: [], name: path };
  const name = parts.pop()!;
  if (isDepot && parts.length > 0) {
    parts[0] = `//${parts[0]}`;
  }
  return { dirs: parts, name };
}

function makeNode(name: string, fullPath: string): TrieNode {
  return {
    name,
    fullPath,
    dirs: new Map(),
    files: [],
    fileCount: 0,
    reviewedCount: 0,
  };
}

/** Compact single-child directory chains (e.g. `//depot` -> `main` -> `//depot/main`). */
function compactNode(node: TrieNode): TrieNode {
  let cur = node;
  while (cur.files.length === 0 && cur.dirs.size === 1) {
    const onlyChild = cur.dirs.values().next().value!;
    cur = {
      name: `${cur.name}/${onlyChild.name}`,
      fullPath: onlyChild.fullPath,
      dirs: onlyChild.dirs,
      files: onlyChild.files,
      fileCount: onlyChild.fileCount,
      reviewedCount: onlyChild.reviewedCount,
    };
  }
  return cur;
}

/** Return the visible files after optionally hiding reviewed files. */
export function filterVisibleFiles(
  files: readonly ReviewFile[],
  hideReviewed: boolean,
  reviewed: ReadonlySet<string>,
  reviewMarkKey: (key: string) => string,
): readonly ReviewFile[] {
  if (!hideReviewed) return files;
  return files.filter((f) => !reviewed.has(reviewMarkKey(f.identity.key)));
}

/**
 * Build a compacted, collapsible depot directory tree ready for O(1) rendering in `FastList`.
 */
export function buildFileTree(opts: {
  readonly files: readonly ReviewFile[];
  readonly hideReviewed: boolean;
  readonly reviewed: ReadonlySet<string>;
  readonly reviewMarkKey: (key: string) => string;
  readonly collapsedDirs: ReadonlySet<string>;
}): FileTreeModel {
  const { files, hideReviewed, reviewed, reviewMarkKey, collapsedDirs } = opts;
  const root = makeNode("", "");
  let visibleFileCount = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const isReviewed = reviewed.has(reviewMarkKey(file.identity.key));
    if (hideReviewed && isReviewed) continue;
    visibleFileCount++;

    const { dirs, name } = splitDepotPath(file.identity.path);
    let cur = root;
    cur.fileCount++;
    if (isReviewed) cur.reviewedCount++;

    let accPath = "";
    for (const seg of dirs) {
      accPath = accPath ? `${accPath}/${seg}` : seg;
      let child = cur.dirs.get(seg);
      if (!child) {
        child = makeNode(seg, accPath);
        cur.dirs.set(seg, child);
      }
      child.fileCount++;
      if (isReviewed) child.reviewedCount++;
      cur = child;
    }
    cur.files.push({ file, fileIndex: i, name, reviewed: isReviewed });
  }

  const rows: FileTreeRow[] = [];
  const fileKeyToRowIndex = new Map<string, number>();

  const emitChildren = (node: TrieNode, depth: number, parentIndex: number) => {
    const sortedDirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const rawDir of sortedDirs) {
      const dir = compactNode(rawDir);
      const collapsed = collapsedDirs.has(dir.fullPath);
      const dirRowIdx = rows.length;
      rows.push({
        kind: "dir",
        dirPath: dir.fullPath,
        label: dir.name,
        depth,
        fileCount: dir.fileCount,
        reviewedCount: dir.reviewedCount,
        collapsed,
        parentIndex,
      });
      if (!collapsed) {
        emitChildren(dir, depth + 1, dirRowIdx);
      }
    }

    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sortedFiles) {
      const fileRowIdx = rows.length;
      fileKeyToRowIndex.set(entry.file.identity.key, fileRowIdx);
      rows.push({
        kind: "file",
        file: entry.file,
        fileIndex: entry.fileIndex,
        label: entry.name,
        depth,
        parentIndex,
      });
    }
  };

  emitChildren(root, 0, -1);

  return {
    rows,
    fileKeyToRowIndex,
    visibleFileCount,
    totalFileCount: files.length,
  };
}
