import type {
  HumanDiscussion,
  PersistedFinding,
  ProcessedDiscussion,
  PullRequestFile,
  ResolvedConfig,
  ReviewPlan,
  ReviewState,
} from '../types.js';
import { buildValidInlineLinesMap, filterAndBudgetFiles } from './diff.js';

export interface PlannerInput {
  previousState: ReviewState | null;
  currentHeadSha: string;
  allPrFiles: PullRequestFile[];
  deltaFiles: PullRequestFile[] | null;
  discussions: HumanDiscussion[];
  forceFullReview: boolean;
  config: ResolvedConfig;
}

function getNewOrUpdatedDiscussions(
  discussions: HumanDiscussion[],
  processed: ProcessedDiscussion[],
): HumanDiscussion[] {
  const processedMap = new Map<string, string>();
  for (const item of processed) {
    processedMap.set(item.id, item.updatedAt);
  }

  return discussions.filter((d) => {
    const prevUpdatedAt = processedMap.get(d.id);
    if (!prevUpdatedAt) return true;
    return d.updatedAt > prevUpdatedAt;
  });
}

function isDiscussionRelevantToFindings(
  discussion: HumanDiscussion,
  revalidatableFindings: PersistedFinding[],
): boolean {
  if (discussion.linkedFindingId) {
    return revalidatableFindings.some((f) => f.id === discussion.linkedFindingId);
  }
  if (discussion.path) {
    return revalidatableFindings.some((f) => f.file === discussion.path);
  }
  // Top-level PR review summaries or issue comments are relevant when there are active findings
  // or code changes.
  return revalidatableFindings.length > 0;
}

/**
 * Layer 1 deterministic incremental planner.
 * Decides whether Layer 2 (AI call) is needed, which files to review, and which
 * existing open/needs_review findings need revalidation.
 */
export function planIncrementalReview(input: PlannerInput): ReviewPlan {
  const { previousState, allPrFiles, deltaFiles, discussions, forceFullReview, config } = input;

  const isFullReview = !previousState || forceFullReview || deltaFiles === null;
  const candidateFiles = isFullReview ? allPrFiles : deltaFiles;

  const { validInlineLinesByFile, prFilePaths } = buildValidInlineLinesMap(
    allPrFiles,
    config.exclude,
  );

  const { includedFiles, skippedFiles, removedFiles } = filterAndBudgetFiles(
    candidateFiles,
    config.exclude,
    {
      maxFiles: config.limits.maxFiles,
      maxDiffChars: config.limits.maxDiffChars,
    },
  );

  const previousProcessed = previousState?.processedDiscussions ?? [];
  const newDiscussions = getNewOrUpdatedDiscussions(discussions, previousProcessed);

  const existingFindings = previousState?.findings ?? [];
  const revalidatableFindings = existingFindings.filter(
    (f) => f.status === 'open' || f.status === 'needs_review',
  );

  const touchedFileSet = new Set<string>([
    ...includedFiles.map((f) => f.filename),
    ...removedFiles,
  ]);

  const findingsToRevalidate = revalidatableFindings.filter((finding) => {
    if (touchedFileSet.has(finding.file)) {
      return true;
    }
    return newDiscussions.some(
      (d) => d.linkedFindingId === finding.id || (d.path !== undefined && d.path === finding.file),
    );
  });

  const relevantNewDiscussions = newDiscussions.filter(
    (d) => includedFiles.length > 0 || isDiscussionRelevantToFindings(d, revalidatableFindings),
  );

  const shouldCallAI =
    includedFiles.length > 0 ||
    findingsToRevalidate.length > 0 ||
    relevantNewDiscussions.length > 0;

  const allDiscussionsProcessed: ProcessedDiscussion[] = discussions.map((d) => ({
    id: d.id,
    updatedAt: d.updatedAt,
  }));

  return {
    shouldCallAI,
    isFullReview,
    filesToReview: includedFiles,
    skippedFiles,
    removedFiles,
    findingsToRevalidate,
    newDiscussions: relevantNewDiscussions,
    allDiscussionsProcessed,
    validInlineLinesByFile,
    prFilePaths,
  };
}
