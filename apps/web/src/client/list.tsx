import { useEffect, useState, type ReactNode } from "react";
import type { Row, RowList, Section, State } from "../shared/api.ts";
import { api } from "./bridge.ts";
import { ROW_HEIGHT, WHOLE_LIST, windowFor } from "./windowing.ts";

/** A filter box appears once a list has more rows than this. */
const FILTERABLE = 8;

/**
 * A scrolling list that draws only the rows in view. Each row is a fixed
 * `ROW_HEIGHT`; spacers above and below keep the scrollbar true to the length.
 */
export function VirtualList<T extends { id: string }>({
  rows,
  label,
  children,
  height = 320,
}: {
  rows: readonly T[];
  label: string;
  children(row: T): ReactNode;
  height?: number;
}) {
  const [top, setTop] = useState(0);
  const { start, end } = windowFor(top, height, rows.length);
  const windowed = rows.length > WHOLE_LIST;
  return (
    <div
      className="virtual-list"
      role="list"
      aria-label={label}
      style={windowed ? { height } : undefined}
      onScroll={(event) => setTop(event.currentTarget.scrollTop)}
    >
      {start > 0 && <div aria-hidden style={{ height: start * ROW_HEIGHT }} />}
      {rows.slice(start, end).map((row) => (
        <div role="listitem" key={row.id}>
          {children(row)}
        </div>
      ))}
      {end < rows.length && (
        <div aria-hidden style={{ height: (rows.length - end) * ROW_HEIGHT }} />
      )}
    </div>
  );
}

/** The rows of one section, reloaded whenever main publishes a new state. */
export function useSection(section: Section, version: number, filter = ""): RowList {
  const [list, setList] = useState<RowList>({ rows: [], total: 0 });
  useEffect(() => {
    let active = true;
    void api
      .call("list", section, filter)
      .then((next) => active && setList(next))
      .catch(() => active && setList({ rows: [], total: 0 }));
    return () => {
      active = false;
    };
  }, [section, version, filter]);
  return list;
}

/** A titled list of one section with a filter box and windowed rows. */
export function SectionList({
  section,
  state,
  title,
  render,
}: {
  section: Section;
  state: State;
  title: string;
  render: (row: Row) => ReactNode;
}) {
  const [filter, setFilter] = useState("");
  const { rows, total } = useSection(section, state.version, filter);
  const count = state.counts[section];
  return (
    <section className="list" aria-label={title}>
      <div className="section-title">
        <h2>{title}</h2>
        <small>{count}</small>
      </div>
      {(count > FILTERABLE || filter) && (
        <input
          className="filter"
          type="search"
          aria-label={`Filter ${title.toLowerCase()}`}
          placeholder="Filter"
          maxLength={256}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}
      <VirtualList rows={rows} label={title}>
        {render}
      </VirtualList>
      {total > rows.length && (
        <small className="list-more">
          Showing {rows.length} of {total}. Filter to narrow the list.
        </small>
      )}
    </section>
  );
}
