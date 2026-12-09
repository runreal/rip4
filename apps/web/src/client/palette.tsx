import { useMemo, useState } from "react";
import type { CommandInfo, CommandList, DesktopCommand } from "../shared/api.ts";
import { rank } from "./keys.ts";
import { Dialog } from "./ui.tsx";

const groupTitles: Record<string, string> = {
  chrome: "Window",
  global: "Workspace and tools",
  review: "Review",
};

/**
 * The command palette: the desktop's commands from the shared catalogue, with
 * their keys after `keys.json`. Choosing one runs it by id, as its key would.
 */
export function Palette({
  list,
  available,
  run,
  close,
}: {
  list: CommandList;
  available(id: DesktopCommand): boolean;
  run(id: DesktopCommand): void;
  close(): void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const items = useMemo(() => {
    const usable = list.commands.filter((item) => item.id !== "palette" && available(item.id));
    if (!query.trim()) return usable;
    return usable
      .map((item) => ({ item, score: rank(query, item.title) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .map(({ item }) => item);
  }, [list, query, available]);
  const index = Math.min(cursor, Math.max(0, items.length - 1));
  const choose = (item: CommandInfo | undefined) => {
    if (!item) return;
    close();
    run(item.id);
  };
  return (
    <Dialog label="Command palette" onClose={close}>
      <h2>Command palette</h2>
      <input
        autoFocus
        type="search"
        aria-label="Command"
        placeholder="Type a command"
        maxLength={128}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setCursor(0);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setCursor(Math.min(items.length - 1, index + 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setCursor(Math.max(0, index - 1));
          } else if (event.key === "Enter") {
            event.preventDefault();
            choose(items[index]);
          }
        }}
      />
      <ul className="palette" role="listbox" aria-label="Commands">
        {items.map((item, i) => (
          <li key={item.id} role="option" aria-selected={i === index}>
            <button
              className="palette-item"
              onMouseEnter={() => setCursor(i)}
              onClick={() => choose(item)}
            >
              <span>{item.title}</span>
              <kbd>{item.labels.join(" / ")}</kbd>
            </button>
          </li>
        ))}
        {!items.length && <li className="muted">No matching command.</li>}
      </ul>
    </Dialog>
  );
}

/** Help: every desktop command and its keys, grouped, and why `keys.json` was not used. */
export function Help({ list, close }: { list: CommandList; close(): void }) {
  const groups = new Map<string, CommandInfo[]>();
  for (const item of list.commands)
    groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  return (
    <Dialog label="Help and key bindings" onClose={close} wide>
      <h2>Help and key bindings</h2>
      {list.error && (
        <p className="error" role="alert">
          {list.error}
        </p>
      )}
      <p className="muted">
        Keys can be changed in keys.json beside connections.json, as in the terminal UI. Tab moves
        between controls while one has focus.
      </p>
      {[...groups].map(([group, items]) => (
        <section key={group} aria-label={groupTitles[group] ?? group}>
          <h3>{groupTitles[group] ?? group}</h3>
          <dl className="help-keys">
            {items.map((item) => (
              <div key={item.id}>
                <dt>
                  <kbd>{item.labels.join(" / ") || "—"}</kbd>
                </dt>
                <dd>{item.title}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
      <div className="controls">
        <button autoFocus onClick={close}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
