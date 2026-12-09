/*
 * Viewport anchors for a stream of file sections (R06-8). A view that shows
 * every file of a review one after another loads the files lazily, so a file
 * above the viewport can grow from one placeholder row to hundreds. An anchor
 * names the row a viewport (or a cursor) is on by its file and by a key that
 * is stable across relayouts; resolving it in the next layout gives the row
 * index that shows the same content, so rows loading above it do not move it.
 *
 * The idea (anchor to a file and a stable row key, not to an offset) follows
 * hunk's `ui/lib/viewportAnchor.ts` (MIT); hunk measures variable row heights,
 * rip4's stream rows are one line each, and no code is copied.
 */

/** What an anchor needs from a layout: rows in sections, each row with a stable key. */
export interface StreamGeometry {
  /** Section (file) keys, in stream order. */
  readonly sections: readonly string[];
  /** The first row of each section, ascending; the last section ends at `rows`. */
  readonly starts: readonly number[];
  readonly rows: number;
  /** A key for one row, unique within its section where it can be, stable across relayouts. */
  rowKey(row: number): string;
}
export interface ViewportAnchor {
  readonly section: string;
  readonly rowKey: string;
  /** Rows from the section's start, used when the keyed row is gone. */
  readonly offset: number;
}

/** The section index holding `row` (binary search over the starts). */
export function sectionAtRow(geometry: StreamGeometry, row: number): number {
  let low = 0,
    high = geometry.starts.length - 1,
    found = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (geometry.starts[mid]! <= row) {
      found = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  return found;
}

export function captureAnchor(geometry: StreamGeometry, row: number): ViewportAnchor | undefined {
  if (row < 0 || row >= geometry.rows) return undefined;
  const section = sectionAtRow(geometry, row);
  if (section < 0) return undefined;
  return {
    section: geometry.sections[section]!,
    rowKey: geometry.rowKey(row),
    offset: row - geometry.starts[section]!,
  };
}

/**
 * The row `anchor` names in `geometry`: the keyed row in its section, else the
 * same offset into the section (clamped to it), else undefined when the
 * section is gone.
 */
export function resolveAnchor(
  geometry: StreamGeometry,
  anchor: ViewportAnchor,
): number | undefined {
  const section = geometry.sections.indexOf(anchor.section);
  if (section < 0) return undefined;
  const start = geometry.starts[section]!;
  const end = geometry.starts[section + 1] ?? geometry.rows;
  // Look near the old offset first: most relayouts keep rows in place inside a file.
  const near = Math.min(Math.max(start, start + anchor.offset), Math.max(start, end - 1));
  for (let distance = 0; near - distance >= start || near + distance < end; distance++) {
    if (near + distance < end && geometry.rowKey(near + distance) === anchor.rowKey)
      return near + distance;
    if (distance && near - distance >= start && geometry.rowKey(near - distance) === anchor.rowKey)
      return near - distance;
  }
  return end > start ? near : start;
}
