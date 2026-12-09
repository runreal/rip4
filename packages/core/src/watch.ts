import { existsSync, readdirSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const IGNORED_SEGMENT = /(?:^|[\\/])(?:\.git|\.DS_Store|node_modules)(?:[\\/]|$)/;
const IGNORED_SUFFIX = /(?:\.swp|\.swo|\.tmp|~)$/;
const MAX_FALLBACK_DIRS = 64;

function isRecursiveFallbackError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" ||
    code === "ENOSYS" ||
    code === "EOPNOTSUPP" ||
    code === "ENOTSUP" ||
    code === "EINVAL"
  );
}

function discoverSubdirs(root: string, limit: number): string[] {
  const result: string[] = [];
  const queue: string[] = [root];
  while (queue.length > 0 && result.length < limit) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (IGNORED_SEGMENT.test(entry.name)) continue;
      const full = join(dir, entry.name);
      result.push(full);
      if (result.length >= limit) break;
      queue.push(full);
    }
  }
  return result;
}

export interface WorkspaceWatcherOptions {
  /** Quiet window before triggering a reload after the last filesystem event. */
  readonly debounceMs?: number;
  /** Maximum delay before flushing under continuous writes (prevents starvation). */
  readonly maxWaitMs?: number;
  /**
   * Called once after the debounce window when not paused.
   * `changedPaths` contains resolved paths of modified files when reported by the OS,
   * or is empty when a full refresh is required (e.g. filename was omitted).
   */
  readonly onChange: (changedPaths: ReadonlySet<string>) => void;
  /** Return true to suppress/defer events (e.g. signed out, active mutation, non-pending review). */
  readonly isPaused: () => boolean;
  /** Called when the watcher transitions between active and inactive due to OS errors. */
  readonly onStateChange?: (active: boolean) => void;
  /** Called when an event is deferred because `isPaused()` returned true. */
  readonly onPausedEvent?: () => void;
  /** Optional `fs.watch` override for testing. */
  readonly watchFn?: typeof watch;
}

/**
 * Debounced, cancellable workspace file watcher using only `node:fs`.
 * Uses native recursive watching where supported (macOS, Windows) and falls
 * back gracefully to non-recursive directory watches on platforms where
 * recursive `fs.watch` is unavailable (both synchronous throws and async error events).
 */
export class WorkspaceWatcher {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly onChange: (changedPaths: ReadonlySet<string>) => void;
  private readonly isPaused: () => boolean;
  private readonly onStateChange: ((active: boolean) => void) | undefined;
  private readonly onPausedEvent: (() => void) | undefined;
  private readonly watchFn: typeof watch;
  private watchers: FSWatcher[] = [];
  private readonly watchedDirs = new Set<string>();
  private focusedFile: string | undefined;
  private focusedFileTarget: string | undefined;
  private focusedFileWatcher: FSWatcher | undefined;
  private watchedRoot: string | undefined;
  private watchedRealRoot: string | undefined;
  private fallbackMode = false;
  private fallbackAttempted = false;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private firstPendingAt: number | undefined;
  private deferred = false;
  private readonly dirtyPaths = new Set<string>();
  private dirtyAll = false;

  constructor(options: WorkspaceWatcherOptions) {
    this.debounceMs = options.debounceMs ?? 200;
    this.maxWaitMs = options.maxWaitMs ?? Math.max(this.debounceMs * 5, 250);
    this.onChange = options.onChange;
    this.isPaused = options.isPaused;
    this.onStateChange = options.onStateChange;
    this.onPausedEvent = options.onPausedEvent;
    this.watchFn = options.watchFn ?? watch;
  }

  get active(): boolean {
    return this.watchers.length > 0;
  }

  get root(): string | undefined {
    return this.watchedRoot;
  }

  get hasDeferred(): boolean {
    return this.deferred;
  }

  start(root: string, fallbackDirs: readonly string[] = []): void {
    if (!root) {
      this.stop();
      return;
    }
    if (this.watchedRoot === root && this.watchers.length > 0) {
      if (this.fallbackMode && fallbackDirs.length > 0) {
        this.addFallbackDirs(fallbackDirs);
      }
      return;
    }
    this.stop();
    const gen = ++this.generation;
    this.watchedRoot = root;
    try {
      this.watchedRealRoot = realpathSync(root);
    } catch {
      this.watchedRealRoot = undefined;
    }

    const watchTarget = this.watchedRealRoot ?? root;
    const ok = this.attach(watchTarget, true, gen, fallbackDirs);
    if (!ok) {
      this.fallbackAttempted = true;
      this.attachFallback(watchTarget, fallbackDirs, gen);
    }

    if (this.watchers.length === 0) {
      this.watchedRoot = undefined;
      this.watchedRealRoot = undefined;
      this.fallbackMode = false;
    }
  }

  /** Add extra directories when running in non-recursive fallback mode. */
  addFallbackDirs(dirs: readonly string[]): void {
    if (!this.fallbackMode || !this.watchedRoot || this.watchers.length === 0) return;
    const gen = this.generation;
    for (const dir of dirs) {
      if (!dir || this.watchedDirs.has(dir)) continue;
      this.attach(dir, false, gen, []);
    }
  }

  /**
   * Watch the currently focused file directly with a non-recursive watcher
   * (`kqueue` on macOS, `inotify` on Linux) alongside the recursive root watcher.
   * On macOS, FSEvents recursive watches on large trees can delay or drop saves
   * right after stream creation; a single direct file watcher is instant and reliable.
   */
  setFocusFile(filePath: string | undefined): void {
    if (!filePath || this.watchers.length === 0) {
      this.closeFocusedFileWatcher();
      return;
    }
    const resolved = resolve(filePath);
    let target = resolved;
    try {
      target = realpathSync(resolved);
    } catch {
      // File may not exist yet or was removed; watch resolved path if possible.
    }
    if (this.focusedFileTarget === target && this.focusedFileWatcher) return;
    this.attachFocusFile(resolved, target, this.generation);
  }

  private attachFocusFile(resolved: string, target: string, gen: number): void {
    this.closeFocusedFileWatcher();
    if (gen !== this.generation || this.watchers.length === 0) return;
    this.focusedFile = resolved;
    this.focusedFileTarget = target;
    try {
      const watcher = this.watchFn(
        target,
        { recursive: false, persistent: false },
        (eventType: string) => {
          if (gen !== this.generation || this.watchers.length === 0) return;
          this.dirtyPaths.add(resolved);
          if (target !== resolved) this.dirtyPaths.add(target);
          if (eventType === "rename") {
            // Atomic editor saves replace the inode; close this stale handle so we can re-attach.
            this.closeFocusedFileWatcher();
          }
          if (this.isPaused()) {
            this.deferred = true;
            this.onPausedEvent?.();
            return;
          }
          this.schedule();
        },
      );
      this.focusedFileWatcher = watcher;
      watcher.on("error", () => {
        if (this.focusedFileWatcher === watcher) {
          this.closeFocusedFileWatcher();
        }
      });
    } catch {
      this.focusedFile = undefined;
      this.focusedFileTarget = undefined;
    }
  }

  private closeFocusedFileWatcher(): void {
    if (this.focusedFileWatcher) {
      try {
        this.focusedFileWatcher.close();
      } catch {
        // Already closed.
      }
      this.focusedFileWatcher = undefined;
    }
    this.focusedFile = undefined;
    this.focusedFileTarget = undefined;
  }

  /**
   * Flush events that arrived while `isPaused()` was true, once unpaused.
   * Uses the normal debounce window so bursts after a mutation coalesce.
   */
  resume(): void {
    if (!this.deferred || this.watchers.length === 0 || this.isPaused()) return;
    this.deferred = false;
    this.schedule();
  }

  private attach(
    dir: string,
    recursive: boolean,
    gen: number,
    fallbackDirs: readonly string[],
  ): boolean {
    if (this.watchedDirs.has(dir)) return true;
    const handleEvent = (_eventType: string, filename: string | Buffer | null) => {
      if (gen !== this.generation || this.watchers.length === 0) return;
      if (filename) {
        const name = typeof filename === "string" ? filename : filename.toString("utf8");
        if (IGNORED_SEGMENT.test(name) || IGNORED_SUFFIX.test(name)) return;
        this.recordPath(dir, name);
      } else {
        this.dirtyAll = true;
      }
      if (this.isPaused()) {
        this.deferred = true;
        this.onPausedEvent?.();
        return;
      }
      this.schedule();
    };

    try {
      const watcher = this.watchFn(dir, { recursive, persistent: false }, handleEvent);
      this.watchers.push(watcher);
      this.watchedDirs.add(dir);
      watcher.on("error", (error: unknown) => {
        if (gen !== this.generation) return;
        this.removeWatcher(watcher, dir);
        if (
          recursive &&
          !this.fallbackAttempted &&
          (this.watchedRoot === dir || this.watchedRealRoot === dir) &&
          isRecursiveFallbackError(error)
        ) {
          this.fallbackAttempted = true;
          this.attachFallback(dir, fallbackDirs, gen);
        }
        if (this.watchers.length === 0) {
          this.clearDeadState();
          this.onStateChange?.(false);
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  private attachFallback(root: string, fallbackDirs: readonly string[], gen: number): void {
    if (gen !== this.generation) return;
    this.fallbackMode = true;
    const dirs = new Set<string>([root, ...fallbackDirs]);
    for (const sub of discoverSubdirs(root, Math.max(0, MAX_FALLBACK_DIRS - dirs.size))) {
      dirs.add(sub);
    }
    for (const dir of dirs) {
      if (dir) this.attach(dir, false, gen, []);
    }
  }

  private removeWatcher(watcher: FSWatcher, dir: string): void {
    const idx = this.watchers.indexOf(watcher);
    if (idx !== -1) this.watchers.splice(idx, 1);
    this.watchedDirs.delete(dir);
    try {
      watcher.close();
    } catch {
      // Already closed.
    }
  }

  private clearDeadState(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.firstPendingAt = undefined;
    this.closeFocusedFileWatcher();
    this.watchedRoot = undefined;
    this.watchedRealRoot = undefined;
    this.watchedDirs.clear();
    this.fallbackMode = false;
    this.deferred = false;
    this.dirtyPaths.clear();
    this.dirtyAll = false;
  }

  private recordPath(dir: string, name: string): void {
    if (!name || name === ".") {
      this.dirtyAll = true;
      return;
    }
    const resolved = resolve(dir, name);
    // macOS FSEvents can coalesce events under load into a root-level event
    // whose filename is the watched directory's own basename rather than a child path.
    if (name === basename(dir) && !existsSync(resolved)) {
      this.dirtyAll = true;
      return;
    }
    this.dirtyPaths.add(resolved);
    if (this.watchedRoot && this.watchedRealRoot) {
      const resolvedRoot = resolve(this.watchedRoot);
      if (this.watchedRealRoot !== resolvedRoot) {
        const relFromLogical = relative(resolvedRoot, resolved);
        if (!relFromLogical.startsWith("..")) {
          this.dirtyPaths.add(resolve(this.watchedRealRoot, relFromLogical));
        }
        const relFromReal = relative(this.watchedRealRoot, resolved);
        if (!relFromReal.startsWith("..")) {
          this.dirtyPaths.add(resolve(resolvedRoot, relFromReal));
        }
      }
    }
  }

  private schedule(): void {
    const now = Date.now();
    if (this.firstPendingAt === undefined) this.firstPendingAt = now;
    const elapsed = now - this.firstPendingAt;
    const delay = Math.max(0, Math.min(this.debounceMs, this.maxWaitMs - elapsed));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.firstPendingAt = undefined;
      if (this.watchers.length === 0) return;
      if (this.isPaused()) {
        this.deferred = true;
        this.onPausedEvent?.();
        return;
      }
      const changed: ReadonlySet<string> = this.dirtyAll ? new Set() : new Set(this.dirtyPaths);
      this.dirtyPaths.clear();
      this.dirtyAll = false;
      this.deferred = false;
      this.onChange(changed);
    }, delay);
  }

  stop(): void {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.firstPendingAt = undefined;
    this.closeFocusedFileWatcher();
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        // Already closed.
      }
    }
    this.watchers = [];
    this.watchedDirs.clear();
    this.watchedRoot = undefined;
    this.watchedRealRoot = undefined;
    this.fallbackMode = false;
    this.fallbackAttempted = false;
    this.deferred = false;
    this.dirtyPaths.clear();
    this.dirtyAll = false;
  }
}
