import type { AiAskEntry, AiFinding, AiFindingStatus, AiReviewRun } from "@rip4/review";
import { JsonStore, type StoredDocument } from "./json-store.ts";

interface StoredAiReview {
  connection: string;
  change: string;
  lastRun?: AiReviewRun;
  findings: AiFinding[];
  asks: AiAskEntry[];
}

interface StoredAiDocument {
  reviews: StoredAiReview[];
}

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FINDINGS_PER_CHANGE = 128;
const MAX_ASKS_PER_CHANGE = 64;

const isString = (v: unknown): v is string => typeof v === "string";

function validAnchor(anchor: unknown): boolean {
  if (!anchor || typeof anchor !== "object") return false;
  const a = anchor as Record<string, unknown>;
  if (a.kind === "change") return true;
  if (!isString(a.file)) return false;
  if (a.kind === "file") return true;
  return (
    a.kind === "line" &&
    (a.side === "old" || a.side === "new") &&
    Number.isSafeInteger(a.start) &&
    Number.isSafeInteger(a.end) &&
    isString(a.revision) &&
    isString(a.fingerprint) &&
    typeof a.unique === "boolean" &&
    Array.isArray(a.text) &&
    Array.isArray(a.before) &&
    Array.isArray(a.after)
  );
}

function validFinding(raw: unknown): raw is AiFinding {
  if (!raw || typeof raw !== "object") return false;
  const f = raw as Record<string, unknown>;
  return (
    isString(f.id) &&
    isString(f.runId) &&
    isString(f.profileId) &&
    isString(f.profileLabel) &&
    isString(f.model) &&
    (f.severity === "important" || f.severity === "nit" || f.severity === "pre_existing") &&
    (f.kind === "concern" || f.kind === "suggestion" || f.kind === "comment") &&
    validAnchor(f.anchor) &&
    isString(f.title) &&
    isString(f.fileLabel) &&
    isString(f.body) &&
    (f.status === "pending" || f.status === "accepted" || f.status === "dismissed") &&
    typeof f.createdAt === "number"
  );
}

function validAsk(raw: unknown): raw is AiAskEntry {
  if (!raw || typeof raw !== "object") return false;
  const a = raw as Record<string, unknown>;
  return (
    isString(a.id) &&
    isString(a.question) &&
    isString(a.answer) &&
    isString(a.model) &&
    validAnchor(a.anchor) &&
    isString(a.fileLabel) &&
    typeof a.createdAt === "number"
  );
}

function parseDocument(data: Record<string, unknown>): StoredAiDocument {
  if (!Array.isArray(data.reviews)) throw new Error("Invalid AI review findings document");
  const reviews: StoredAiReview[] = [];
  for (const raw of data.reviews) {
    if (!raw || typeof raw !== "object") throw new Error("Invalid AI review entry");
    const r = raw as Record<string, unknown>;
    if (!isString(r.connection) || !isString(r.change)) {
      throw new Error("Invalid AI review key");
    }
    if (!Array.isArray(r.findings) || !r.findings.every(validFinding)) {
      throw new Error("Invalid AI review finding");
    }
    const asks = Array.isArray(r.asks) ? r.asks : [];
    if (!asks.every(validAsk)) {
      throw new Error("Invalid AI ask entry");
    }
    reviews.push({
      connection: r.connection,
      change: r.change,
      ...(r.lastRun && typeof r.lastRun === "object" ? { lastRun: r.lastRun as AiReviewRun } : {}),
      findings: r.findings as AiFinding[],
      asks: asks as AiAskEntry[],
    });
  }
  return { reviews };
}

function pendingChangeNumber(key: string): number | undefined {
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || (value[0] !== "pending" && value[0] !== "shelved")) return undefined;
  const num = value[1];
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

/**
 * Separate persistence layer for AI findings and Ask About Q&A (`ai-findings.json`),
 * keeping AI output cleanly separated from human review notes (`annotations.json`).
 */
export class AiFindingsStore {
  private readonly store: JsonStore<StoredAiDocument>;

  constructor(readonly path: string) {
    this.store = new JsonStore<StoredAiDocument>({
      path,
      version: 1,
      label: "AI review findings",
      parse: parseDocument,
      empty: () => ({ reviews: [] }),
      otherVersion: "quarantine",
      maxBytes: MAX_BYTES,
      indent: 0,
    });
  }

  get storage(): StoredDocument {
    return this.store;
  }

  async readFor(
    connection: string,
    change: string,
  ): Promise<{
    lastRun?: AiReviewRun;
    findings: readonly AiFinding[];
    asks: readonly AiAskEntry[];
  }> {
    const doc = await this.store.read();
    const hit = doc.reviews.find((r) => r.connection === connection && r.change === change);
    if (!hit) return { findings: [], asks: [] };
    return {
      ...(hit.lastRun ? { lastRun: hit.lastRun } : {}),
      findings: hit.findings,
      asks: hit.asks,
    };
  }

  async saveRun(
    connection: string,
    change: string,
    run: AiReviewRun,
    findings: readonly AiFinding[],
    mode: "replace" | "append" = "replace",
  ): Promise<void> {
    await this.store.update((doc) => {
      let entry = doc.reviews.find((r) => r.connection === connection && r.change === change);
      if (!entry) {
        entry = { connection, change, findings: [], asks: [] };
        doc.reviews.push(entry);
      }
      entry.lastRun = run;
      const merged = mode === "append" ? [...entry.findings, ...findings] : [...findings];
      entry.findings = merged.slice(-MAX_FINDINGS_PER_CHANGE);
    });
  }

  async updateFinding(
    connection: string,
    change: string,
    id: string,
    patch: Partial<{ status: AiFindingStatus; promotedNoteId: string }>,
  ): Promise<void> {
    await this.store.update((doc) => {
      const entry = doc.reviews.find((r) => r.connection === connection && r.change === change);
      if (!entry) return;
      const idx = entry.findings.findIndex((f) => f.id === id);
      if (idx < 0) return;
      entry.findings[idx] = { ...entry.findings[idx]!, ...patch };
    });
  }

  async addAsk(connection: string, change: string, ask: AiAskEntry): Promise<void> {
    await this.store.update((doc) => {
      let entry = doc.reviews.find((r) => r.connection === connection && r.change === change);
      if (!entry) {
        entry = { connection, change, findings: [], asks: [] };
        doc.reviews.push(entry);
      }
      entry.asks = [...entry.asks, ask].slice(-MAX_ASKS_PER_CHANGE);
    });
  }

  async updateAsk(
    connection: string,
    change: string,
    id: string,
    patch: Partial<{ includeInExport: boolean; promotedNoteId: string }>,
  ): Promise<void> {
    await this.store.update((doc) => {
      const entry = doc.reviews.find((r) => r.connection === connection && r.change === change);
      if (!entry) return;
      const idx = entry.asks.findIndex((a) => a.id === id);
      if (idx < 0) return;
      entry.asks[idx] = { ...entry.asks[idx]!, ...patch };
    });
  }

  async clear(connection: string, change: string): Promise<void> {
    await this.store.update((doc) => {
      doc.reviews = doc.reviews.filter(
        (r) => !(r.connection === connection && r.change === change),
      );
    });
  }

  async prune(
    connection: string,
    pending: (change: number) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const gone = new Set<string>();
    for (const review of (await this.store.read()).reviews) {
      if (review.connection !== connection) continue;
      const num = pendingChangeNumber(review.change);
      signal?.throwIfAborted();
      if (num !== undefined && !(await pending(num))) gone.add(review.change);
    }
    signal?.throwIfAborted();
    if (!gone.size) return [];
    const removed: string[] = [];
    await this.store.update((doc) => {
      doc.reviews = doc.reviews.filter((r) => {
        const drop = r.connection === connection && gone.has(r.change);
        if (drop) removed.push(r.change);
        return !drop;
      });
    });
    return removed;
  }
}
