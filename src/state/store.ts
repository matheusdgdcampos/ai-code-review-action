import { ReviewStateSchema, type PersistedFinding, type ReviewState } from '../types.js';

export const STATE_MARKER_PREFIX = '<!-- opencode-review-state:v1';
export const STATE_MARKER_SUFFIX = '-->';
export const INLINE_MARKER_PREFIX = '<!-- opencode-review-inline:';

const MAX_PROCESSED_DISCUSSIONS = 250;
const MAX_CLOSED_FINDINGS = 100;

export interface ParsedStateResult {
  state: ReviewState | null;
  corrupted: boolean;
  error?: string;
}

/**
 * Extracts and validates the hidden JSON review state from the persistent Summary Comment body.
 */
export function parseReviewState(commentBody: string | null | undefined): ParsedStateResult {
  if (!commentBody) {
    return { state: null, corrupted: false };
  }

  const startIdx = commentBody.indexOf(STATE_MARKER_PREFIX);
  if (startIdx === -1) {
    return { state: null, corrupted: false };
  }

  const jsonStart = startIdx + STATE_MARKER_PREFIX.length;
  const endIdx = commentBody.indexOf(STATE_MARKER_SUFFIX, jsonStart);
  if (endIdx === -1) {
    return { state: null, corrupted: true, error: 'Missing closing HTML comment marker' };
  }

  const rawJson = commentBody.slice(jsonStart, endIdx).trim();
  if (!rawJson) {
    return { state: null, corrupted: true, error: 'Empty state JSON block' };
  }

  try {
    const parsedJson: unknown = JSON.parse(rawJson);
    const result = ReviewStateSchema.safeParse(parsedJson);
    if (!result.success) {
      return {
        state: null,
        corrupted: true,
        error: `State schema validation failed: ${result.error.issues.map((i) => i.message).join('; ')}`,
      };
    }
    return { state: result.data, corrupted: false };
  } catch (err) {
    return {
      state: null,
      corrupted: true,
      error: err instanceof Error ? err.message : 'Invalid JSON in state block',
    };
  }
}

/**
 * Compacts state metadata (trimming old closed findings and oldest processed discussions)
 * so the Summary Comment never approaches GitHub's 65,536-character limit.
 */
export function compactReviewState(state: ReviewState): ReviewState {
  const activeFindings = state.findings.filter(
    (f) => f.status === 'open' || f.status === 'needs_review',
  );
  const closedFindings = state.findings.filter(
    (f) => f.status !== 'open' && f.status !== 'needs_review',
  );

  const keptClosed = closedFindings.slice(-MAX_CLOSED_FINDINGS);
  const compactFindings: PersistedFinding[] = [...activeFindings, ...keptClosed].map((f) => ({
    ...f,
    // Keep persisted state compact: omit long descriptions/suggestions from the HTML state block.
    description: undefined,
    suggestion: undefined,
  }));

  const keptDiscussions = state.processedDiscussions.slice(-MAX_PROCESSED_DISCUSSIONS);

  return {
    schemaVersion: 1,
    lastReviewedHeadSha: state.lastReviewedHeadSha,
    lastProcessedAt: state.lastProcessedAt,
    findings: compactFindings,
    processedDiscussions: keptDiscussions,
  };
}

/**
 * Serializes the compacted ReviewState into a hidden HTML comment block.
 */
export function serializeReviewState(state: ReviewState): string {
  const compacted = compactReviewState(state);
  return `${STATE_MARKER_PREFIX}\n${JSON.stringify(compacted)}\n${STATE_MARKER_SUFFIX}`;
}

export function formatInlineMarker(findingId: string): string {
  return `${INLINE_MARKER_PREFIX}id=${findingId} -->`;
}

export function extractInlineFindingId(commentBody: string): string | null {
  const match = commentBody.match(/<!--\s*opencode-review-inline:id=([a-zA-Z0-9_-]+)\s*-->/);
  return match?.[1] ?? null;
}

export interface RawInlineCommentRef {
  id: number;
  body: string;
  path?: string;
  line?: number;
}

/**
 * Reconstructs minimal known finding references from existing Action inline comments
 * when the Summary Comment is missing or corrupted.
 */
export function buildFallbackKnownFindingIds(inlineComments: RawInlineCommentRef[]): Set<string> {
  const ids = new Set<string>();
  for (const comment of inlineComments) {
    const id = extractInlineFindingId(comment.body);
    if (id) ids.add(id);
  }
  return ids;
}
