import { randomUUID } from "node:crypto";
import {
  BUILTIN_REVIEW_PROFILES,
  loadCustomReviewProfiles,
  resolveReviewProfile,
  runAskAbout,
  runCodeReview,
  verifyProviderConnection,
  type AiProviderConfig,
  type CreateEngineFn,
  type ProviderCheckResult,
  type ReviewProfile,
  type ReviewToolFileEntry,
} from "@rip4/ai";
import {
  createAnchor,
  formatAgentFeedback,
  formatSingleFindingForAgent,
  locateAnchor,
  type AiAskEntry,
  type AiFinding,
  type AiFindingStatus,
  type AiFindingView,
  type AiReviewRun,
  type Anchor,
  type FeedbackFileMapping,
  type FeedbackTargetHint,
  type FileDiff,
  type NoteScope,
  type Placement,
  type ReviewFeedbackContext,
  type ReviewFeedbackPayload,
  type ReviewSession,
  type ReviewThread,
} from "@rip4/review";
import {
  AiConfigStore,
  activeProviderOf,
  aiConfigPath,
  aiProfilesDir,
  defaultAiReviewConfig,
  type AiExportMode,
  type AiReviewConfig,
} from "./ai-config.ts";
import { AiFindingsStore } from "./ai-findings-store.ts";
import { AiSecretStore, type SecretStatus } from "./ai-secrets.ts";
import { PlanStaleError } from "./errors.ts";
import {
  FeedbackSinkRegistry,
  type FeedbackDeliveryResult,
  type FeedbackSink,
} from "./feedback-sink.ts";
import type { StoredDocument } from "./json-store.ts";
import type { NoteWrite } from "./annotations.ts";

export interface AiReviewPane {
  readonly review: ReviewSession | undefined;
  readonly reviewFile: string | undefined;
  readonly diffs: readonly FileDiff[];
  readonly reviewDiffs: Readonly<Record<string, FileDiff>>;
  readonly reviewCounts: Readonly<Record<string, { additions: number; deletions: number }>>;
  readonly client: string;
  readonly workspaceRoot?: string;
  readonly changeLabel?: string;
  readonly changeTitle?: string;
  readonly server?: string;
  readonly reviewLoading: boolean;
  readonly paneStale: boolean;
}

export interface AiReviewHost {
  pane(): AiReviewPane;
  connection(): string | undefined;
  selectReviewFile(key: string): Promise<void>;
  readNotes(): Promise<readonly ReviewThread[]>;
  addNote(edit: NoteWrite): Promise<void>;
}

export interface AiReviewSnapshot {
  readonly config: AiReviewConfig;
  readonly profiles: readonly ReviewProfile[];
  readonly providerStatus: SecretStatus;
  readonly running: boolean;
  readonly asking: boolean;
  readonly statusMessage: string;
  readonly activeTool?: string;
  readonly stepCount: number;
  readonly streamText: string;
  readonly lastRun?: AiReviewRun;
  readonly findings: readonly AiFindingView[];
  readonly inlineFindings: readonly AiFindingView[];
  readonly findingsByFile: Readonly<Record<string, AiFindingView[]>>;
  readonly counts: Readonly<Record<string, number>>;
  readonly asks: readonly AiAskEntry[];
  readonly error?: string;
}

export interface StartAiReviewOptions {
  readonly scope?: "change" | "file";
  readonly profileId?: string;
  readonly providerId?: string;
  readonly extraInstructions?: string;
}

export interface AskAiOptions {
  readonly question: string;
  readonly scope: NoteScope;
  readonly selectedCode?: string;
  readonly findingId?: string;
  readonly providerId?: string;
}

export interface ExportAgentOptions {
  readonly includeNotes?: boolean;
  readonly includeMode?: AiExportMode;
  readonly includeAsks?: boolean;
  readonly targetHint?: FeedbackTargetHint;
}

export interface ReviewAgentControllerOptions {
  readonly configStore?: AiConfigStore;
  readonly findingsStore?: AiFindingsStore;
  readonly secretStore?: AiSecretStore;
  readonly profilesDir?: string;
  readonly createEngine?: CreateEngineFn;
  readonly fetch?: typeof globalThis.fetch;
}

const DEFAULT_SECRET_STATUS: SecretStatus = Object.freeze({
  configured: false,
  source: "none",
  keychainAvailable: false,
  keychainBackend: "Unknown",
});

function reviewChangeKey(review: ReviewSession, client: string): string {
  const source = review.source;
  return JSON.stringify(
    source.kind === "revisions"
      ? [source.kind, source.file.key, source.before, source.after]
      : source.kind === "range"
        ? [source.kind, source.from, source.to]
        : [source.kind, source.change, source.kind === "pending" ? client : null],
  );
}

function defaultChangeLabel(review: ReviewSession): string {
  const source = review.source;
  if (source.kind === "pending") {
    return source.change === "default"
      ? "Default changelist (pending)"
      : `Change ${source.change} (pending)`;
  }
  if (source.kind === "shelved") return `Change ${source.change} (shelved)`;
  if (source.kind === "submitted") return `Change ${source.change} (submitted)`;
  if (source.kind === "range") return `Changes @${source.from},@${source.to}`;
  return `${source.file.path}#${source.before} -> #${source.after}`;
}

export class ReviewAgentController {
  readonly sinks = new FeedbackSinkRegistry();
  private readonly configStore: AiConfigStore;
  private readonly findingsStore: AiFindingsStore;
  private readonly secretStore: AiSecretStore;
  private readonly profilesDir: string;
  private readonly createEngine?: CreateEngineFn;
  private readonly fetchFn?: typeof globalThis.fetch;
  private readonly listeners = new Set<() => void>();

  private config: AiReviewConfig = defaultAiReviewConfig();
  private profiles: readonly ReviewProfile[] = BUILTIN_REVIEW_PROFILES;
  private providerStatus: SecretStatus = DEFAULT_SECRET_STATUS;
  private rawFindings: AiFinding[] = [];
  private rawAsks: AiAskEntry[] = [];
  private lastRun: AiReviewRun | undefined;
  private activeKey = "";
  private running = false;
  private asking = false;
  private statusMessage = "";
  private activeTool: string | undefined;
  private stepCount = 0;
  private streamText = "";
  private error: string | undefined;
  private activeAbort: AbortController | undefined;
  private loadedConfig = false;
  private snapshot: AiReviewSnapshot;

  constructor(
    private readonly host: AiReviewHost,
    findingsPath: string,
    options: ReviewAgentControllerOptions = {},
  ) {
    this.configStore = options.configStore ?? new AiConfigStore(aiConfigPath());
    this.findingsStore = options.findingsStore ?? new AiFindingsStore(findingsPath);
    this.secretStore = options.secretStore ?? new AiSecretStore();
    this.profilesDir = options.profilesDir ?? aiProfilesDir();
    if (options.createEngine) this.createEngine = options.createEngine;
    if (options.fetch) this.fetchFn = options.fetch;
    this.snapshot = this.buildSnapshot();
  }

  get storage(): readonly StoredDocument[] {
    return [this.configStore.storage, this.findingsStore.storage];
  }

  getSnapshot = (): AiReviewSnapshot => this.snapshot;

  subscribe = (callback: () => void): (() => void) => {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  };

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const cb of this.listeners) cb();
  }

  private contextKey(): { connection: string; change: string; review: ReviewSession } | undefined {
    const pane = this.host.pane();
    const connection = this.host.connection();
    if (!pane.review || !connection) return undefined;
    return {
      connection,
      change: reviewChangeKey(pane.review, pane.client),
      review: pane.review,
    };
  }

  private viewFinding(finding: AiFinding): AiFindingView {
    const pane = this.host.pane();
    const review = pane.review;
    const keys = new Set(review?.files.map((f) => f.identity.key) ?? []);
    const anchor = finding.anchor;
    const fileKey = anchor.kind !== "change" ? anchor.file : undefined;
    const available = anchor.kind !== "change" && keys.has(anchor.file);
    let placement: Placement | undefined;
    if (anchor.kind === "line") {
      if (!available) {
        placement = "outdated";
      } else {
        const diff =
          anchor.file === pane.reviewFile && !pane.reviewLoading && !pane.paneStale
            ? pane.diffs[0]
            : pane.paneStale
              ? undefined
              : pane.reviewDiffs[anchor.file];
        placement = locateAnchor(anchor, diff);
      }
    }
    return {
      id: finding.id,
      runId: finding.runId,
      profileId: finding.profileId,
      profileLabel: finding.profileLabel,
      model: finding.model,
      severity: finding.severity,
      kind: finding.kind,
      title: finding.title,
      fileLabel: finding.fileLabel,
      scope: anchor.kind,
      ...(fileKey ? { fileKey } : {}),
      ...(anchor.kind === "line"
        ? { side: anchor.side, startLine: anchor.start, endLine: anchor.end }
        : {}),
      ...(placement !== undefined ? { placement } : {}),
      available,
      body: finding.body,
      ...(finding.reasoning ? { reasoning: finding.reasoning } : {}),
      ...(finding.originalCode ? { originalCode: finding.originalCode } : {}),
      ...(finding.suggestedCode ? { suggestedCode: finding.suggestedCode } : {}),
      ...(finding.confidence !== undefined ? { confidence: finding.confidence } : {}),
      status: finding.status,
      ...(finding.promotedNoteId ? { promotedNoteId: finding.promotedNoteId } : {}),
      createdAt: finding.createdAt,
    };
  }

  private buildSnapshot(): AiReviewSnapshot {
    const pane = this.host.pane();
    const findings = this.rawFindings.map((f) => this.viewFinding(f));
    const findingsByFile: Record<string, AiFindingView[]> = {};
    const counts: Record<string, number> = {};
    for (const f of findings) {
      if (f.fileKey) {
        (findingsByFile[f.fileKey] ??= []).push(f);
        if (f.status !== "dismissed") {
          counts[f.fileKey] = (counts[f.fileKey] ?? 0) + 1;
        }
      }
    }
    const inlineFindings = pane.reviewFile ? (findingsByFile[pane.reviewFile] ?? []) : [];
    return Object.freeze({
      config: this.config,
      profiles: this.profiles,
      providerStatus: this.providerStatus,
      running: this.running,
      asking: this.asking,
      statusMessage: this.statusMessage,
      ...(this.activeTool ? { activeTool: this.activeTool } : {}),
      stepCount: this.stepCount,
      streamText: this.streamText,
      ...(this.lastRun ? { lastRun: this.lastRun } : {}),
      findings,
      inlineFindings,
      findingsByFile,
      counts,
      asks: [...this.rawAsks],
      ...(this.error ? { error: this.error } : {}),
    });
  }

  /** Load configuration, custom profiles, and active provider key status. */
  async loadConfig(): Promise<AiReviewConfig> {
    this.config = await this.configStore.read();
    const custom = await loadCustomReviewProfiles(this.profilesDir).catch(() => []);
    this.profiles = [...BUILTIN_REVIEW_PROFILES, ...custom];
    const active = activeProviderOf(this.config);
    this.providerStatus = await this.secretStore.status(active);
    this.loadedConfig = true;
    this.emit();
    return this.config;
  }

  /** Synchronize persisted findings & asks with the currently open review. */
  async syncReview(): Promise<void> {
    if (!this.loadedConfig) await this.loadConfig();
    const ctx = this.contextKey();
    if (!ctx) {
      if (this.activeKey || this.rawFindings.length || this.rawAsks.length) {
        this.activeKey = "";
        this.rawFindings = [];
        this.rawAsks = [];
        this.lastRun = undefined;
        this.emit();
      }
      return;
    }
    const sig = `${ctx.connection}\0${ctx.change}`;
    if (sig === this.activeKey) {
      // Re-evaluate line placements against newly loaded diffs.
      this.emit();
      return;
    }
    this.activeKey = sig;
    const stored = await this.findingsStore.readFor(ctx.connection, ctx.change);
    if (sig !== this.activeKey) return;
    this.rawFindings = [...stored.findings];
    this.rawAsks = [...stored.asks];
    this.lastRun = stored.lastRun;
    this.error = undefined;
    this.emit();
  }

  /** Cancel any in-flight AI review or Ask About operation. */
  cancel(): void {
    if (!this.activeAbort) return;
    this.activeAbort.abort();
    this.activeAbort = undefined;
    if (this.running || this.asking) {
      this.running = false;
      this.asking = false;
      this.activeTool = undefined;
      this.statusMessage = "AI operation cancelled.";
      this.emit();
    }
  }

  private buildToolFiles(pane: AiReviewPane, review: ReviewSession): ReviewToolFileEntry[] {
    return review.files.map((f) => {
      const diff = pane.reviewDiffs[f.identity.key];
      const count = pane.reviewCounts[f.identity.key];
      return {
        key: f.identity.key,
        depotPath: f.identity.path,
        ...(diff?.localPath ? { localPath: diff.localPath } : {}),
        action: f.action,
        type: f.type,
        oldLabel: f.oldLabel,
        newLabel: f.newLabel,
        ...(count ? { additions: count.additions, deletions: count.deletions } : {}),
      };
    });
  }

  /** Start a read-only `libfx` code review over the open Perforce review. */
  async startReview(options: StartAiReviewOptions = {}): Promise<AiReviewRun> {
    if (this.running || this.asking) {
      throw new Error("An AI review or question is already running; cancel it first");
    }
    if (!this.loadedConfig) await this.loadConfig();
    const ctx = this.contextKey();
    const pane = this.host.pane();
    if (!ctx || !pane.review) {
      throw new Error("Open a changelist review before running AI code review");
    }
    const review = pane.review;
    const scope = options.scope ?? "change";
    const targetEntry =
      scope === "file" ? review.files.find((f) => f.identity.key === pane.reviewFile) : undefined;
    if (scope === "file" && !targetEntry) {
      throw new Error("Select a file to run a single-file AI review");
    }

    const provider = activeProviderOf(this.config, options.providerId);
    const secret = await this.secretStore.resolve(provider);
    if (provider.requiresApiKey !== false && !secret.key) {
      throw new Error(
        `No API key found for ${provider.name}. Configure it in AI Settings or run \`rip4 ai auth set --provider ${provider.id}\` (or set ${provider.envVar ?? "AI_GATEWAY_API_KEY"}).`,
      );
    }

    const profile = resolveReviewProfile(
      options.profileId ?? this.config.activeProfileId,
      this.profiles,
    );
    const ac = new AbortController();
    this.activeAbort = ac;
    this.running = true;
    this.error = undefined;
    this.streamText = "";
    this.stepCount = 0;
    this.activeTool = undefined;
    this.statusMessage = `Running ${profile.label} review (${provider.model})…`;
    if (scope === "change") {
      this.rawFindings = [];
    }
    this.emit();

    const streamed: AiFinding[] = [];
    try {
      const result = await runCodeReview({
        provider,
        ...(secret.key ? { apiKey: secret.key } : {}),
        profile,
        scope,
        ...(targetEntry ? { targetFile: targetEntry.identity.path } : {}),
        changeLabel: pane.changeLabel ?? defaultChangeLabel(review),
        ...(pane.changeTitle ? { changeTitle: pane.changeTitle } : {}),
        ...(pane.workspaceRoot ? { workspaceRoot: pane.workspaceRoot } : {}),
        allowWorkspaceRead: this.config.allowWorkspaceRead,
        includeProjectRules: this.config.includeProjectRules,
        ...((options.extraInstructions ?? this.config.extraInstructions)
          ? { extraInstructions: options.extraInstructions ?? this.config.extraInstructions }
          : {}),
        maxTurns: this.config.maxTurns,
        maxFilesPerRun: this.config.maxFilesPerRun,
        files: this.buildToolFiles(pane, review),
        loadDiff: (fileKey, signal) => review.load(fileKey, signal),
        signal: ac.signal,
        ...(this.createEngine ? { createEngine: this.createEngine } : {}),
        ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
        onEvent: (event) => {
          if (this.activeAbort !== ac) return;
          if (event.type === "status") {
            this.statusMessage = event.message;
          } else if (event.type === "tool_start") {
            this.activeTool = event.name;
            this.stepCount = event.step;
            this.statusMessage = `Inspecting (${event.name}, step ${event.step})…`;
          } else if (event.type === "tool_end") {
            this.activeTool = undefined;
          } else if (event.type === "text_delta") {
            this.streamText += event.delta;
          } else if (event.type === "finding") {
            streamed.push(event.finding);
            this.rawFindings = [...this.rawFindings, event.finding];
            this.statusMessage = `Found ${this.rawFindings.length} issue(s)…`;
          } else if (event.type === "summary") {
            this.statusMessage = "Review complete.";
          }
          this.emit();
        },
      });

      this.lastRun = result.run;
      this.statusMessage =
        result.run.status === "cancelled"
          ? "AI review cancelled."
          : `Review done: ${result.findings.length} finding(s) (${result.summary.counts.important} important, ${result.summary.counts.nit} nit).`;
      await this.findingsStore.saveRun(
        ctx.connection,
        ctx.change,
        result.run,
        result.findings,
        scope === "file" ? "append" : "replace",
      );
      return result.run;
    } catch (err) {
      if (!ac.signal.aborted) {
        this.error = err instanceof Error ? err.message : String(err);
        this.statusMessage = "AI review failed.";
      }
      throw err;
    } finally {
      if (this.activeAbort === ac) this.activeAbort = undefined;
      this.running = false;
      this.activeTool = undefined;
      this.emit();
    }
  }

  /** Ask a read-only question anchored to a line range, file, change, or finding. */
  async askAbout(options: AskAiOptions): Promise<AiAskEntry> {
    const question = options.question.trim();
    if (!question) throw new Error("Enter a question to ask the AI reviewer");
    if (this.running || this.asking) {
      throw new Error("An AI review or question is already running; cancel it first");
    }
    if (!this.loadedConfig) await this.loadConfig();
    const ctx = this.contextKey();
    const pane = this.host.pane();
    if (!ctx || !pane.review) {
      throw new Error("Open a review before asking a question");
    }
    const review = pane.review;
    const provider = activeProviderOf(this.config, options.providerId);
    const secret = await this.secretStore.resolve(provider);
    if (provider.requiresApiKey !== false && !secret.key) {
      throw new Error(
        `No API key found for ${provider.name}. Configure it in AI Settings or run \`rip4 ai auth set --provider ${provider.id}\`.`,
      );
    }

    let anchor: Anchor = { kind: "change" };
    let fileLabel = "Change";
    const askScope = options.scope;
    if (askScope.kind !== "change") {
      const file = review.files.find((f) => f.identity.key === askScope.file);
      fileLabel = file?.identity.path ?? askScope.file;
      if (askScope.kind === "line") {
        const diff =
          askScope.file === pane.reviewFile ? pane.diffs[0] : pane.reviewDiffs[askScope.file];
        try {
          anchor = createAnchor(askScope, diff);
        } catch {
          anchor = { kind: "file", file: askScope.file };
        }
      } else {
        anchor = askScope;
      }
    }

    const finding = options.findingId
      ? this.rawFindings.find((f) => f.id === options.findingId)
      : undefined;
    const contextParts: string[] = [];
    if (anchor.kind === "line") {
      contextParts.push(`File: ${fileLabel} (${anchor.side} lines ${anchor.start}-${anchor.end})`);
    } else if (anchor.kind === "file") {
      contextParts.push(`File: ${fileLabel}`);
    } else {
      contextParts.push(`Scope: entire review (${pane.changeLabel ?? defaultChangeLabel(review)})`);
    }
    if (finding) {
      contextParts.push(
        `Related AI finding [${finding.severity}]: ${finding.title}\n${finding.body}`,
      );
    }
    if (options.selectedCode?.trim()) {
      contextParts.push(`Selected code:\n\`\`\`\n${options.selectedCode.trim()}\n\`\`\``);
    }

    const ac = new AbortController();
    this.activeAbort = ac;
    this.asking = true;
    this.error = undefined;
    this.streamText = "";
    this.stepCount = 0;
    this.activeTool = undefined;
    this.statusMessage = `Asking ${provider.model}…`;
    this.emit();

    try {
      const res = await runAskAbout({
        provider,
        ...(secret.key ? { apiKey: secret.key } : {}),
        question,
        changeLabel: pane.changeLabel ?? defaultChangeLabel(review),
        ...(pane.changeTitle ? { changeTitle: pane.changeTitle } : {}),
        selectedContext: contextParts.join("\n\n"),
        ...(pane.workspaceRoot ? { workspaceRoot: pane.workspaceRoot } : {}),
        allowWorkspaceRead: this.config.allowWorkspaceRead,
        includeProjectRules: this.config.includeProjectRules,
        maxTurns: Math.min(this.config.maxTurns, 8),
        maxFilesPerRun: this.config.maxFilesPerRun,
        files: this.buildToolFiles(pane, review),
        loadDiff: (fileKey, signal) => review.load(fileKey, signal),
        signal: ac.signal,
        ...(this.createEngine ? { createEngine: this.createEngine } : {}),
        ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
        onEvent: (event) => {
          if (this.activeAbort !== ac) return;
          if (event.type === "text_delta") {
            this.streamText += event.delta;
          } else if (event.type === "tool_start") {
            this.activeTool = event.name;
            this.stepCount = event.step;
            this.statusMessage = `Checking ${event.name}…`;
          } else if (event.type === "tool_end") {
            this.activeTool = undefined;
          }
          this.emit();
        },
      });

      const entry: AiAskEntry = {
        id: randomUUID(),
        question,
        answer: res.answer || "(No answer returned)",
        model: res.model,
        anchor,
        fileLabel,
        createdAt: Date.now(),
        includeInExport: false,
      };
      this.rawAsks = [...this.rawAsks, entry];
      this.statusMessage = "Answer ready.";
      await this.findingsStore.addAsk(ctx.connection, ctx.change, entry);
      return entry;
    } catch (err) {
      if (!ac.signal.aborted) {
        this.error = err instanceof Error ? err.message : String(err);
        this.statusMessage = "Ask AI failed.";
      }
      throw err;
    } finally {
      if (this.activeAbort === ac) this.activeAbort = undefined;
      this.asking = false;
      this.activeTool = undefined;
      this.emit();
    }
  }

  async setFindingStatus(id: string, status: AiFindingStatus): Promise<void> {
    const ctx = this.contextKey();
    if (!ctx) throw new Error("Open a review first");
    const idx = this.rawFindings.findIndex((f) => f.id === id);
    if (idx < 0) throw new PlanStaleError("Finding no longer exists");
    this.rawFindings = this.rawFindings.map((f) => (f.id === id ? { ...f, status } : f));
    await this.findingsStore.updateFinding(ctx.connection, ctx.change, id, { status });
    this.emit();
  }

  /** Promote an AI finding into a manual Local Review Note (`annotations.json`). */
  async promoteFindingToNote(id: string): Promise<void> {
    const ctx = this.contextKey();
    if (!ctx) throw new Error("Open a review first");
    const finding = this.rawFindings.find((f) => f.id === id);
    if (!finding) throw new PlanStaleError("Finding no longer exists");

    const textParts = [`[AI · ${finding.severity}] ${finding.title}`];
    if (finding.body && finding.body !== finding.title) textParts.push(finding.body);
    if (finding.suggestedCode) {
      textParts.push(`Suggested:\n${finding.suggestedCode}`);
    }
    const text = textParts.join("\n\n").slice(0, 2000);

    if (finding.anchor.kind !== "change" && this.host.pane().reviewFile !== finding.anchor.file) {
      await this.host.selectReviewFile(finding.anchor.file);
    }

    const edit: NoteWrite =
      finding.anchor.kind === "change"
        ? { action: "add", kind: finding.kind, scope: "change", text }
        : finding.anchor.kind === "file"
          ? { action: "add", kind: finding.kind, scope: "file", text }
          : {
              action: "add",
              kind: finding.kind,
              scope: "line",
              side: finding.anchor.side,
              start: finding.anchor.start,
              end: finding.anchor.end,
              text,
            };

    await this.host.addNote(edit);
    const promotedNoteId = `promoted:${Date.now()}`;
    this.rawFindings = this.rawFindings.map((f) =>
      f.id === id ? { ...f, status: "accepted", promotedNoteId } : f,
    );
    await this.findingsStore.updateFinding(ctx.connection, ctx.change, id, {
      status: "accepted",
      promotedNoteId,
    });
    this.emit();
  }

  async toggleAskExport(id: string): Promise<void> {
    const ctx = this.contextKey();
    if (!ctx) throw new Error("Open a review first");
    const target = this.rawAsks.find((a) => a.id === id);
    if (!target) throw new PlanStaleError("Q&A entry no longer exists");
    const includeInExport = !target.includeInExport;
    this.rawAsks = this.rawAsks.map((a) => (a.id === id ? { ...a, includeInExport } : a));
    await this.findingsStore.updateAsk(ctx.connection, ctx.change, id, { includeInExport });
    this.emit();
  }

  async promoteAskToNote(id: string): Promise<void> {
    const ctx = this.contextKey();
    if (!ctx) throw new Error("Open a review first");
    const entry = this.rawAsks.find((a) => a.id === id);
    if (!entry) throw new PlanStaleError("Q&A entry no longer exists");
    const text = `Q: ${entry.question}\n\nA: ${entry.answer}`.slice(0, 2000);
    if (entry.anchor.kind !== "change" && this.host.pane().reviewFile !== entry.anchor.file) {
      await this.host.selectReviewFile(entry.anchor.file);
    }
    const edit: NoteWrite =
      entry.anchor.kind === "change"
        ? { action: "add", kind: "comment", scope: "change", text }
        : entry.anchor.kind === "file"
          ? { action: "add", kind: "comment", scope: "file", text }
          : {
              action: "add",
              kind: "comment",
              scope: "line",
              side: entry.anchor.side,
              start: entry.anchor.start,
              end: entry.anchor.end,
              text,
            };
    await this.host.addNote(edit);
    const promotedNoteId = `promoted:${Date.now()}`;
    this.rawAsks = this.rawAsks.map((a) => (a.id === id ? { ...a, promotedNoteId } : a));
    await this.findingsStore.updateAsk(ctx.connection, ctx.change, id, { promotedNoteId });
    this.emit();
  }

  async clearFindings(): Promise<void> {
    const ctx = this.contextKey();
    if (!ctx) return;
    this.rawFindings = [];
    this.rawAsks = [];
    this.lastRun = undefined;
    this.streamText = "";
    this.statusMessage = "Cleared AI findings.";
    await this.findingsStore.clear(ctx.connection, ctx.change);
    this.emit();
  }

  async jumpToFinding(id: string): Promise<{ side?: "old" | "new"; placement?: Placement }> {
    const ctx = this.contextKey();
    const finding = this.rawFindings.find((f) => f.id === id);
    if (!ctx || !finding || finding.anchor.kind === "change") {
      throw new Error("Finding does not reference a specific file");
    }
    const anchor = finding.anchor;
    if (!ctx.review.files.some((f) => f.identity.key === anchor.file)) {
      throw new Error("Finding file is no longer in the review");
    }
    const pane = this.host.pane();
    if (pane.reviewFile !== anchor.file || pane.reviewLoading) {
      await this.host.selectReviewFile(anchor.file);
    }
    const next = this.host.pane();
    if (next.review !== ctx.review || next.reviewFile !== anchor.file) {
      throw new PlanStaleError("Review changed");
    }
    return anchor.kind === "line"
      ? { side: anchor.side, placement: locateAnchor(anchor, next.diffs[0]) }
      : {};
  }

  private buildFeedbackContext(): ReviewFeedbackContext {
    const pane = this.host.pane();
    const review = pane.review;
    if (!review) throw new Error("Open a review first");
    const files: FeedbackFileMapping[] = review.files.map((f) => {
      const diff = pane.reviewDiffs[f.identity.key];
      return {
        fileKey: f.identity.key,
        depotPath: f.identity.path,
        ...(diff?.localPath ? { localPath: diff.localPath } : {}),
      };
    });
    const source = review.source;
    const changeNumber =
      source.kind === "pending" || source.kind === "shelved" || source.kind === "submitted"
        ? source.change
        : undefined;
    return {
      changeLabel: pane.changeLabel ?? defaultChangeLabel(review),
      ...(changeNumber !== undefined ? { changeNumber } : {}),
      sourceKind: source.kind,
      ...(pane.changeTitle ? { changeTitle: pane.changeTitle } : {}),
      ...(pane.client ? { client: pane.client } : {}),
      ...(pane.workspaceRoot ? { workspaceRoot: pane.workspaceRoot } : {}),
      ...(pane.server ? { server: pane.server } : {}),
      files,
    };
  }

  /** Build the shared v1/v2 `ReviewFeedbackPayload` for agent export or delivery. */
  async buildFeedbackPayload(options: ExportAgentOptions = {}): Promise<ReviewFeedbackPayload> {
    if (!this.loadedConfig) await this.loadConfig();
    const context = this.buildFeedbackContext();
    const includeMode = options.includeMode ?? this.config.exportMode;
    const selectedFindings = this.rawFindings.filter((f) =>
      includeMode === "accepted" ? f.status === "accepted" : f.status !== "dismissed",
    );
    const notes = options.includeNotes === false ? [] : await this.host.readNotes();
    const asks =
      options.includeAsks === false ? [] : this.rawAsks.filter((a) => a.includeInExport === true);

    const pane = this.host.pane();
    const outdatedIds: string[] = [];
    for (const f of selectedFindings) {
      if (f.anchor.kind === "line") {
        const diff =
          f.anchor.file === pane.reviewFile ? pane.diffs[0] : pane.reviewDiffs[f.anchor.file];
        if (diff && locateAnchor(f.anchor, diff) === "outdated") outdatedIds.push(f.id);
      }
    }
    for (const n of notes) {
      if (n.anchor.kind === "line") {
        const diff =
          n.anchor.file === pane.reviewFile ? pane.diffs[0] : pane.reviewDiffs[n.anchor.file];
        if (diff && locateAnchor(n.anchor, diff) === "outdated") outdatedIds.push(n.id);
      }
    }

    return {
      schemaVersion: 1,
      context,
      ...(this.lastRun?.summary ? { summary: this.lastRun.summary } : {}),
      findings: selectedFindings,
      notes,
      ...(asks.length ? { asks } : {}),
      ...(outdatedIds.length ? { outdatedIds } : {}),
      ...(options.targetHint ? { targetHint: options.targetHint } : {}),
    };
  }

  async exportForAgent(options: ExportAgentOptions = {}): Promise<{
    payload: ReviewFeedbackPayload;
    markdown: string;
  }> {
    const payload = await this.buildFeedbackPayload(options);
    return { payload, markdown: formatAgentFeedback(payload) };
  }

  exportSingleFinding(id: string): string {
    const finding = this.rawFindings.find((f) => f.id === id);
    if (!finding) throw new PlanStaleError("Finding no longer exists");
    const context = this.buildFeedbackContext();
    const pane = this.host.pane();
    const outdated =
      finding.anchor.kind === "line"
        ? locateAnchor(
            finding.anchor,
            finding.anchor.file === pane.reviewFile
              ? pane.diffs[0]
              : pane.reviewDiffs[finding.anchor.file],
          ) === "outdated"
        : false;
    return formatSingleFindingForAgent(finding, context, outdated);
  }

  async deliverToSink(
    sinkId: string,
    options: ExportAgentOptions = {},
  ): Promise<FeedbackDeliveryResult> {
    const sink: FeedbackSink | undefined = this.sinks.get(sinkId);
    if (!sink) throw new Error(`Unknown feedback sink: ${sinkId}`);
    if (!sink.available) {
      throw new Error(sink.unavailableReason ?? `Feedback sink "${sink.label}" is unavailable`);
    }
    const { payload, markdown } = await this.exportForAgent({
      ...options,
      targetHint: options.targetHint ?? sink.targetHint,
    });
    return sink.deliver(payload, markdown);
  }

  async updateConfig(
    patch: Partial<Omit<AiReviewConfig, "providers">> & { providers?: readonly AiProviderConfig[] },
  ): Promise<AiReviewConfig> {
    this.config = await this.configStore.update(patch);
    this.providerStatus = await this.secretStore.status(activeProviderOf(this.config));
    this.emit();
    return this.config;
  }

  async saveProvider(provider: AiProviderConfig, makeActive = true): Promise<AiReviewConfig> {
    this.config = await this.configStore.saveProvider(provider, makeActive);
    this.providerStatus = await this.secretStore.status(activeProviderOf(this.config));
    this.emit();
    return this.config;
  }

  async removeProvider(id: string): Promise<AiReviewConfig> {
    this.config = await this.configStore.removeProvider(id);
    this.providerStatus = await this.secretStore.status(activeProviderOf(this.config));
    this.emit();
    return this.config;
  }

  async setApiKey(providerId: string, apiKey: string): Promise<SecretStatus> {
    await this.secretStore.setKey(providerId, apiKey);
    const provider = activeProviderOf(this.config, providerId);
    const status = await this.secretStore.status(provider);
    if (provider.id === this.config.activeProviderId) {
      this.providerStatus = status;
      this.emit();
    }
    return status;
  }

  async clearApiKey(providerId: string): Promise<SecretStatus> {
    await this.secretStore.clearKey(providerId);
    const provider = activeProviderOf(this.config, providerId);
    const status = await this.secretStore.status(provider);
    if (provider.id === this.config.activeProviderId) {
      this.providerStatus = status;
      this.emit();
    }
    return status;
  }

  async testConnection(providerId?: string): Promise<ProviderCheckResult> {
    if (!this.loadedConfig) await this.loadConfig();
    const provider = activeProviderOf(this.config, providerId);
    const secret = await this.secretStore.resolve(provider);
    return verifyProviderConnection(
      provider,
      secret.key,
      this.fetchFn ? { fetch: this.fetchFn } : {},
    );
  }

  async prune(pending: (change: number) => Promise<boolean>, signal?: AbortSignal) {
    const connection = this.host.connection();
    if (!connection) return [];
    return this.findingsStore.prune(connection, pending, signal);
  }
}
