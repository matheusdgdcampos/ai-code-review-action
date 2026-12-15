import type {
  AIReviewPayload,
  FailOn,
  PersistedFinding,
  ReconciledFinding,
  ReconciliationResult,
  ResolvedConfig,
  Severity,
} from '../types.js';
import { computeFindingFingerprint } from './fingerprint.js';

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export function shouldFailForOpenFindings(
  findings: Pick<PersistedFinding, 'status' | 'severity'>[],
  failOn: FailOn,
): boolean {
  if (failOn === 'none') return false;
  const threshold = SEVERITY_RANK[failOn];
  return findings.some((f) => f.status === 'open' && SEVERITY_RANK[f.severity] >= threshold);
}

export interface ReconcileInput {
  previousFindings: PersistedFinding[];
  aiPayload: AIReviewPayload;
  validInlineLinesByFile: Map<string, Set<number>>;
  prFilePaths: Set<string>;
  revalidatedIds: Set<string>;
  currentHeadSha: string;
  config: ResolvedConfig;
}

function nextFindingNumber(existingFindings: PersistedFinding[]): number {
  let max = 0;
  for (const f of existingFindings) {
    const match = f.id.match(/^finding-(\d+)$/);
    if (match?.[1]) {
      const n = Number.parseInt(match[1], 10);
      if (n > max) max = n;
    }
  }
  return max + 1;
}

function formatFindingId(n: number): string {
  return `finding-${String(n).padStart(3, '0')}`;
}

/**
 * Reconciles existing findings, AI revalidations, and AI new findings into the 5-state lifecycle:
 * open | fixed | dismissed | stale | needs_review.
 */
export function reconcileFindings(input: ReconcileInput): ReconciliationResult {
  const {
    previousFindings,
    aiPayload,
    validInlineLinesByFile,
    prFilePaths,
    revalidatedIds,
    currentHeadSha,
    config,
  } = input;

  const revalidationMap = new Map(aiPayload.revalidations.map((r) => [r.id, r]));
  const reconciledList: ReconciledFinding[] = [];

  for (const prev of previousFindings) {
    if (!revalidatedIds.has(prev.id)) {
      reconciledList.push({
        ...prev,
        description: prev.description ?? prev.title,
        suggestion: prev.suggestion ?? null,
        isNew: false,
        statusChanged: false,
      });
      continue;
    }

    const decision = revalidationMap.get(prev.id);
    if (!decision) {
      // Never silently drop a finding if the AI omitted it from revalidations[].
      reconciledList.push({
        ...prev,
        description: prev.description ?? prev.title,
        suggestion: prev.suggestion ?? null,
        lastSeenHeadSha: currentHeadSha,
        isNew: false,
        statusChanged: false,
      });
      continue;
    }

    const statusChanged = decision.status !== prev.status;
    reconciledList.push({
      ...prev,
      status: decision.status,
      line: decision.newLine ?? prev.line,
      lastSeenHeadSha: currentHeadSha,
      statusReason: decision.reason,
      description: prev.description ?? prev.title,
      suggestion: prev.suggestion ?? null,
      isNew: false,
      statusChanged,
    });
  }

  const knownActiveOrDismissedFingerprints = new Set(
    reconciledList
      .filter((f) => f.status === 'open' || f.status === 'dismissed' || f.status === 'needs_review')
      .map((f) => f.fingerprint),
  );

  const allowedSeverities = new Set(config.review.severities);
  const allowedCategories = new Set(config.review.categories);

  let nextIdNum = nextFindingNumber(previousFindings);
  const candidateNewFindings: ReconciledFinding[] = [];

  for (const rawFinding of aiPayload.newFindings) {
    if (!prFilePaths.has(rawFinding.file)) continue;
    if (!allowedSeverities.has(rawFinding.severity)) continue;
    if (!allowedCategories.has(rawFinding.category)) continue;

    const fingerprint = computeFindingFingerprint({
      file: rawFinding.file,
      category: rawFinding.category,
      symbolOrAnchor: rawFinding.symbolOrAnchor,
      title: rawFinding.title,
    });

    if (knownActiveOrDismissedFingerprints.has(fingerprint)) {
      continue;
    }
    knownActiveOrDismissedFingerprints.add(fingerprint);

    candidateNewFindings.push({
      id: formatFindingId(nextIdNum++),
      fingerprint,
      status: 'open',
      severity: rawFinding.severity,
      category: rawFinding.category,
      file: rawFinding.file,
      line: rawFinding.line,
      title: rawFinding.title,
      description: rawFinding.description,
      suggestion: config.review.includeSuggestions ? (rawFinding.suggestion ?? null) : null,
      symbolOrAnchor: rawFinding.symbolOrAnchor,
      inlineCommentId: null,
      firstSeenHeadSha: currentHeadSha,
      lastSeenHeadSha: currentHeadSha,
      statusReason: null,
      isNew: true,
      statusChanged: true,
    });
  }

  // Enforce maxFindings cap across active open findings, prioritized by severity.
  const existingOpenCount = reconciledList.filter((f) => f.status === 'open').length;
  const remainingCapacity = Math.max(0, config.review.maxFindings - existingOpenCount);

  const sortedNew = [...candidateNewFindings].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
  );
  const acceptedNew = sortedNew.slice(0, remainingCapacity);

  const newInlineFindings: ReconciledFinding[] = [];
  const newSummaryOnlyFindings: ReconciledFinding[] = [];

  for (const finding of acceptedNew) {
    const validLines = validInlineLinesByFile.get(finding.file);
    const canPostInline =
      config.review.commentInline && validLines !== undefined && validLines.has(finding.line);

    if (canPostInline) {
      newInlineFindings.push(finding);
    } else {
      newSummaryOnlyFindings.push(finding);
    }
  }

  const allFindings = [...reconciledList, ...acceptedNew];
  const openFindings = allFindings.filter((f) => f.status === 'open');

  const shouldFailJob = shouldFailForOpenFindings(openFindings, config.review.failOn);

  return {
    findings: allFindings,
    newInlineFindings,
    newSummaryOnlyFindings,
    openFindingsCount: openFindings.length,
    newFindingsCount: acceptedNew.length,
    shouldFailJob,
  };
}
