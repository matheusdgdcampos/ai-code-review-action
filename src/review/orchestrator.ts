import type { AIProvider } from '../ai/provider.js';
import { loadConfigAndProfile } from '../config/loader.js';
import type { GitHubClient, InlineReviewCommentInput } from '../github/client.js';
import { collectPullRequestDiscussions } from '../github/discussions.js';
import { publishReview } from '../github/publisher.js';
import { buildFallbackKnownFindingIds, parseReviewState } from '../state/store.js';
import type {
  ActionInputs,
  PersistedFinding,
  PullRequestFile,
  PullRequestMetadata,
  ReviewState,
  ReviewStatus,
} from '../types.js';
import { extractContextSnippet } from './diff.js';
import { planIncrementalReview } from './planner.js';
import { buildReviewPrompt } from './prompt.js';
import { reconcileFindings } from './reconciler.js';

export interface OrchestratorDeps {
  github: GitHubClient;
  aiProvider: AIProvider;
  inputs: ActionInputs;
  prNumber: number;
  dryRun?: boolean;
  logger?: {
    info: (msg: string) => void;
    warning: (msg: string) => void;
  };
}

export interface OrchestratorResult {
  status: ReviewStatus;
  findingsCount: number;
  openFindingsCount: number;
  summary: string;
  shouldFailJob: boolean;
  renderedInlineComments?: InlineReviewCommentInput[];
  renderedSummaryComment?: string;
  finalState?: ReviewState;
}

export async function runReviewOrchestrator(deps: OrchestratorDeps): Promise<OrchestratorResult> {
  const { github, aiProvider, inputs, prNumber, dryRun = false } = deps;
  const log = deps.logger ?? {
    info: (msg: string) => console.log(msg),
    warning: (msg: string) => console.warn(msg),
  };

  // Step 1: Fetch PR metadata
  const prMetadata: PullRequestMetadata = await github.getPullRequest(prNumber);
  const analyzedHeadSha = prMetadata.headSha;

  // Step 2: Load config & profile strictly from baseSha
  const { config, profileContent } = await loadConfigAndProfile(inputs, github, prMetadata.baseSha);

  if (!config.enabled) {
    log.info('Code review is disabled in repository configuration.');
    return {
      status: 'skipped',
      findingsCount: 0,
      openFindingsCount: 0,
      summary: 'Review skipped because enabled=false in config.',
      shouldFailJob: false,
    };
  }

  // Step 3: Collect state & human discussions
  const collected = await collectPullRequestDiscussions(github, prNumber);
  const parsedState = parseReviewState(collected.existingSummaryComment?.body);

  let previousState: ReviewState | null = parsedState.state;
  if (parsedState.corrupted) {
    log.warning(
      `Existing review state comment was corrupted (${parsedState.error ?? 'unknown error'}). Reconstructing minimal context and running full review.`,
    );
    const fallbackIds = buildFallbackKnownFindingIds(collected.actionInlineComments);
    if (fallbackIds.size > 0) {
      log.info(`Recovered ${fallbackIds.size} existing inline finding reference(s).`);
    }
    previousState = null;
  }

  // Step 4: Diff & Layer 1 Incremental Planning
  const allPrFiles = await github.listPullRequestFiles(prNumber);

  let deltaFiles: PullRequestFile[] | null = null;
  let forceFullReview = false;

  if (previousState?.lastReviewedHeadSha) {
    if (previousState.lastReviewedHeadSha === analyzedHeadSha) {
      deltaFiles = [];
    } else {
      const comparison = await github.compareCommits(
        previousState.lastReviewedHeadSha,
        analyzedHeadSha,
      );
      if (comparison.fallbackToFull) {
        log.warning(comparison.reason ?? 'Falling back to full PR diff.');
        forceFullReview = true;
      } else {
        deltaFiles = comparison.files;
      }
    }
  } else {
    forceFullReview = true;
  }

  const plan = planIncrementalReview({
    previousState,
    currentHeadSha: analyzedHeadSha,
    allPrFiles,
    deltaFiles,
    discussions: collected.discussions,
    forceFullReview,
    config,
  });

  if (!plan.shouldCallAI) {
    log.info(
      'No actionable diff changes, affected findings, or relevant human discussions. Skipping AI call.',
    );
    const openCount = (previousState?.findings ?? []).filter((f) => f.status === 'open').length;
    return {
      status: 'skipped_no_changes',
      findingsCount: 0,
      openFindingsCount: openCount,
      summary: 'No actionable changes to review.',
      shouldFailJob: false,
    };
  }

  // Step 5: Targeted Context Enrichment (±N lines at headSha) ONLY for findings under revalidation
  const snippetsByFindingId = new Map<string, string>();
  const fileContentCache = new Map<string, string | null>();

  for (const finding of plan.findingsToRevalidate) {
    if (!fileContentCache.has(finding.file)) {
      const content = await github.getFileContentAtRef(finding.file, analyzedHeadSha);
      fileContentCache.set(finding.file, content);
    }
    const fileContent = fileContentCache.get(finding.file);
    if (fileContent === null || fileContent === undefined) {
      snippetsByFindingId.set(finding.id, '(File deleted or unavailable at headSha)');
    } else {
      snippetsByFindingId.set(
        finding.id,
        extractContextSnippet(fileContent, finding.line, config.limits.contextSnippetLines),
      );
    }
  }

  const { systemPrompt, userPrompt } = buildReviewPrompt({
    profileContent,
    config,
    prMetadata,
    filesToReview: plan.filesToReview,
    findingsToRevalidate: plan.findingsToRevalidate,
    snippetsByFindingId,
    newDiscussions: plan.newDiscussions,
  });

  const aiResponse = await aiProvider.generateReview({
    systemPrompt,
    userPrompt,
    model: config.model,
    timeoutMs: 120_000,
  });

  // Step 6: Validation, Fingerprinting & 5-State Reconciliation
  const previousFindings: PersistedFinding[] = previousState?.findings ?? [];
  const revalidatedIds = new Set(plan.findingsToRevalidate.map((f) => f.id));

  const reconciled = reconcileFindings({
    previousFindings,
    aiPayload: aiResponse.parsed,
    validInlineLinesByFile: plan.validInlineLinesByFile,
    prFilePaths: plan.prFilePaths,
    revalidatedIds,
    currentHeadSha: analyzedHeadSha,
    config,
  });

  // Step 7: Stale HEAD Guard before any write API call
  if (!dryRun) {
    const latestPr = await github.getPullRequest(prNumber);
    if (latestPr.headSha !== analyzedHeadSha) {
      log.warning(
        `PR head moved during review (${analyzedHeadSha.slice(0, 7)} -> ${latestPr.headSha.slice(0, 7)}); aborting publish to avoid stale state.`,
      );
      return {
        status: 'aborted_stale_head',
        findingsCount: 0,
        openFindingsCount: previousFindings.filter((f) => f.status === 'open').length,
        summary: 'PR head moved during review; publish aborted.',
        shouldFailJob: false,
      };
    }
  }

  const published = await publishReview(
    {
      github,
      prNumber,
      headSha: analyzedHeadSha,
      reconciled,
      existingSummaryCommentId: collected.existingSummaryComment?.id ?? null,
      skippedFiles: plan.skippedFiles,
      language: config.language,
      summaryText: aiResponse.parsed.summary,
      processedDiscussions: plan.allDiscussionsProcessed,
      commentInline: config.review.commentInline,
      onWarning: log.warning,
    },
    dryRun,
  );

  return {
    status: 'completed',
    findingsCount: reconciled.newFindingsCount,
    openFindingsCount: reconciled.openFindingsCount,
    summary: aiResponse.parsed.summary,
    shouldFailJob: reconciled.shouldFailJob,
    renderedInlineComments: published.renderedInlineComments,
    renderedSummaryComment: published.renderedSummaryComment,
    finalState: published.finalState,
  };
}
