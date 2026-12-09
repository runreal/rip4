import type { FeedbackTargetHint, ReviewFeedbackPayload } from "@rip4/review";

export type FeedbackSinkKind = "clipboard" | "claude-code" | "codex" | "acp";

export interface FeedbackDeliveryResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly bytes: number;
}

/**
 * Transport-agnostic delivery seam for review feedback.
 * v1 registers the clipboard sink; v2 registers direct delivery sinks for
 * running Claude Code, Codex, and ACP sessions without changing v1 payload
 * construction or UI triage flows.
 */
export interface FeedbackSink {
  readonly id: string;
  readonly kind: FeedbackSinkKind;
  readonly label: string;
  readonly targetHint: FeedbackTargetHint;
  readonly available: boolean;
  readonly unavailableReason?: string;
  deliver(
    payload: ReviewFeedbackPayload,
    formattedMarkdown: string,
  ): Promise<FeedbackDeliveryResult>;
}

export class FeedbackSinkRegistry {
  private readonly sinks = new Map<string, FeedbackSink>();

  register(sink: FeedbackSink): void {
    this.sinks.set(sink.id, sink);
  }

  unregister(id: string): void {
    this.sinks.delete(id);
  }

  list(): readonly FeedbackSink[] {
    return [...this.sinks.values()];
  }

  get(id: string): FeedbackSink | undefined {
    return this.sinks.get(id);
  }
}

export function createClipboardFeedbackSink(
  copy: (text: string) => void | Promise<void>,
): FeedbackSink {
  return {
    id: "clipboard",
    kind: "clipboard",
    label: "Copy formatted Markdown for coding agent",
    targetHint: "generic",
    available: true,
    async deliver(_payload, formattedMarkdown) {
      await copy(formattedMarkdown);
      const bytes = Buffer.byteLength(formattedMarkdown, "utf8");
      return {
        ok: true,
        summary: `Copied agent review (${bytes} bytes)`,
        bytes,
      };
    },
  };
}
