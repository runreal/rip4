import { dirname, join } from "node:path";
import { JsonStore, type StoredDocument } from "./json-store.ts";
import { profilesPath } from "./profiles.ts";

export type Theme = "dark" | "light" | "runreal" | "runreal-light";
export const THEMES: readonly Theme[] = ["dark", "light", "runreal", "runreal-light"];

export function isTheme(value: unknown): value is Theme {
  return value === "dark" || value === "light" || value === "runreal" || value === "runreal-light";
}

export function toggleThemePolarity(theme: Theme): Theme {
  switch (theme) {
    case "dark":
      return "light";
    case "light":
      return "dark";
    case "runreal":
      return "runreal-light";
    case "runreal-light":
      return "runreal";
  }
}
export interface WorkspaceHistory {
  readonly key: string;
  readonly recent: readonly string[];
}
export interface UiState {
  readonly theme: Theme;
  /**
   * True once the user has chosen a theme (toggled it). Until then the
   * terminal UI uses `theme` (dark) and the desktop follows the system. A
   * stored "light" counts as chosen: it can only come from a toggle.
   */
  readonly themeChosen: boolean;
  readonly workspaces: readonly WorkspaceHistory[];
  /** Optional persisted sidebar width in terminal columns (set by user resize). */
  readonly sidebarColumns?: number;
}

function parse(data: Record<string, unknown>): UiState {
  const theme: Theme = isTheme(data.theme) ? data.theme : "dark";
  const rawSidebar = data.sidebarColumns;
  const sidebarColumns =
    typeof rawSidebar === "number" &&
    Number.isInteger(rawSidebar) &&
    rawSidebar >= 16 &&
    rawSidebar <= 160
      ? rawSidebar
      : undefined;
  return {
    theme,
    themeChosen: data.themeChosen === true || theme !== "dark",
    ...(sidebarColumns !== undefined ? { sidebarColumns } : {}),
    workspaces: (Array.isArray(data.workspaces) ? data.workspaces : [])
      .filter(
        (item): item is { key: string; recent: string[] } =>
          !!item &&
          typeof item.key === "string" &&
          Array.isArray(item.recent) &&
          item.recent.every((name: unknown) => typeof name === "string"),
      )
      .slice(0, 32)
      .map((item) => ({ key: item.key, recent: [...new Set(item.recent)].slice(0, 12) })),
  };
}

/** Cosmetic per-user state; an unusable file is set aside rather than blocking the UI. */
export class UiStateStore {
  private readonly store: JsonStore<UiState>;
  constructor(readonly path = join(dirname(profilesPath()), "ui-state.json")) {
    this.store = new JsonStore<UiState>({
      path,
      version: 1,
      label: "UI settings",
      parse,
      empty: () => ({ theme: "dark", themeChosen: false, workspaces: [] }),
      otherVersion: "quarantine",
      maxBytes: 256 * 1024,
    });
  }
  get quarantined(): readonly string[] {
    return this.store.quarantined;
  }
  /** The stored document, for notices about files set aside. */
  get storage(): StoredDocument {
    return this.store;
  }
  flush(): Promise<void> {
    return this.store.flush();
  }
  read(): Promise<UiState> {
    return this.store.read();
  }
  async remember(key: string, workspace: string): Promise<void> {
    await this.store.transform((state) => {
      const previous = state.workspaces.find((item) => item.key === key);
      const recent = [
        workspace,
        ...(previous?.recent ?? []).filter((item) => item !== workspace),
      ].slice(0, 12);
      return {
        ...state,
        workspaces: [{ key, recent }, ...state.workspaces.filter((item) => item.key !== key)].slice(
          0,
          32,
        ),
      };
    });
  }
  async theme(theme: Theme): Promise<void> {
    await this.store.transform((state) => ({ ...state, theme, themeChosen: true }));
  }
  async sidebarColumns(columns: number | undefined): Promise<void> {
    await this.store.transform((state) => {
      const { sidebarColumns: _drop, ...rest } = state;
      return columns === undefined ? rest : { ...rest, sidebarColumns: Math.round(columns) };
    });
  }
}
