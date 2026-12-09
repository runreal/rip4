export * from "./settings.ts";
export * from "./profiles.ts";

export * from "./connection.ts";
export { parsePort, type ParsedPort, type PortFamily, type PortProtocol } from "@rip4/p4";

export * from "./query.ts";
export * from "./plan.ts";
export * from "./ui-state.ts";
export * from "./errors.ts";
export * from "./json-store.ts";
export * from "./storage-notices.ts";
export * from "./operations.ts";
export * from "./mutations.ts";
export * from "./mutation-runner.ts";
export * from "./server-identity.ts";
export * from "./commands.ts";

export * from "./shell.ts";
export * from "./watch.ts";
export * from "./connection-manager.ts";

export * from "./workspaces.ts";
export { age, type MeasuredSummary } from "./workspace-summary.ts";

export * from "./changelists.ts";
export * from "./changelist-rules.ts";

export * from "./review-state.ts";
export * from "./launcher.ts";
export {
  analyzeSemanticDiff,
  associateReviewContent,
  codeFenceFor,
  compareTexts,
  configureDiffWorker,
  DEFAULT_MAX_SEMANTIC_BYTES,
  DEFAULT_MAX_SEMANTIC_LINES,
  detectSemanticLanguage,
  diffEngine,
  exceededBudget,
  DIFF_BUDGET_SUMMARY,
  distinctLabels,
  extractSymbolName,
  formatAgentFeedback,
  formatSingleFindingForAgent,
  lineIndex,
  lineTarget,
  MAX_RANGE_FILES,
  OUTDATED_FEEDBACK_LABEL,
  parsePatch,
  placeOnLines,
  reviewSide,
  searchLines,
  wordEmphasis,
  type AiAskEntry,
  type AiFinding,
  type AiFindingSeverity,
  type AiFindingStatus,
  type AiFindingView,
  type AiReviewRun,
  type AiReviewSummary,
  type AiTokenUsage,
  type DiffHunk,
  type DiffLine,
  type DiffLineKind,
  type DiffOptions,
  type DiffWorkerSource,
  type FeedbackFileMapping,
  type FeedbackTargetHint,
  type FileDiff,
  type ParsedDiff,
  type Range as DiffRange,
  type RangeScope,
  type ReviewFeedbackContext,
  type ReviewFeedbackPayload,
  type ReviewMatch,
  type ReviewSession,
  type SemanticChangeKind,
  type SemanticDiffOptions,
  type SemanticDiffResult,
  type SemanticDiffSummary,
  type SemanticFallbackReason,
  type SemanticLanguage,
  type SemanticLineAnnotation,
  type SemanticSymbolGroup,
} from "@rip4/review";
export {
  BUILTIN_DEFAULT_PROFILE_ID,
  BUILTIN_REVIEW_PROFILES,
  discoverGatewayModels,
  getLibfxBackendInfo,
  verifyProviderConnection,
  type AiProviderConfig,
  type AiProviderKind,
  type CreateEngineFn,
  type ProviderCheckResult,
  type ReviewProfile,
} from "@rip4/ai";
export * from "./ai-secrets.ts";
export * from "./ai-config.ts";
export * from "./ai-findings-store.ts";
export * from "./feedback-sink.ts";
export * from "./ai-review-controller.ts";

export * from "./submission.ts";
export * from "./submit-rules.ts";
export * from "./outcomes.ts";
export * from "./activity.ts";

export type { ResolveMode, SubmitIssue, SubmitOptions, UnchangedPolicy } from "@rip4/p4";

export * from "./files.ts";
export type { FileIdentity, FileScope, Progress, ChangeNumber, FileMutation } from "@rip4/p4";
export { isFileType } from "@rip4/p4";

export * from "./desktop-files.ts";
export * from "./annotations.ts";
export * from "./review-notes.ts";
export * from "./viewport-anchor.ts";

export type {
  SwarmIntegration,
  SwarmStatus,
  SwarmReview,
  SwarmComment,
  SwarmReply,
  SwarmWatch,
  SwarmFeed,
} from "./swarm.ts";
export { readSwarmCa, SWARM_POLL } from "./swarm.ts";
