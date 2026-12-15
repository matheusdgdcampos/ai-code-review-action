import type { AIProvider } from '../ai/provider.js';
import { loadConfigAndProfile } from '../config/loader.js';
import type { GitHubClient, InlineReviewCommentInput } from '../github/client.js';
import { collectPullRequestDiscussions } from '../github/discussions.js';
import { publishReview } from '../github/publisher.js';
import { PipelineStageError, type PipelineStage } from '../logging/safe-error.js';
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
import { reconcileFindings, shouldFailForOpenFindings } from './reconciler.js';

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

async function runStage<T>(stage: PipelineStage, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PipelineStageError) throw err;
    throw new PipelineStageError(stage, err);
  }
}

export async function runReviewOrchestrator(deps: OrchestratorDeps): Promise<OrchestratorResult> {
  const { github, aiProvider, inputs, prNumber, dryRun = false } = deps;
  const log = deps.logger ?? {
    info: (msg: string) => console.log(msg),
    warning: (msg: string) => console.warn(msg),
  };
  const runStartMs = Date.now();

  // Step 1: Fetch PR metadata
  log.info(`[1/7] Fetching PR #${prNumber} metadata...`);
  const prMetadata: PullRequestMetadata = await runStage('pr-metadata', () =>
    github.getPullRequest(prNumber),
  );
  const analyzedHeadSha = prMetadata.headSha;
  log.info(
    `[1/7] Loaded PR #${prNumber} (base: ${prMetadata.baseSha.slice(0, 7)}, head: ${analyzedHeadSha.slice(0, 7)}).`,
  );

  // Step 2: Load config & profile strictly from baseSha
  log.info(
    `[2/7] Loading review configuration and profile from base commit ${prMetadata.baseSha.slice(0, 7)}...`,
  );
  const { config, profileContent } = await runStage('config', () =>
    loadConfigAndProfile(inputs, github, prMetadata.baseSha),
  );
  log.info(
    `[2/7] Config loaded (profile: ${config.review.profile}, language: ${config.language}, fail-on: ${config.review.failOn}, limits: ${config.limits.minFiles !== undefined ? `min=${config.limits.minFiles}, ` : ''}max=${config.limits.maxFiles}).`,
  );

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
  log.info('[3/7] Collecting PR discussions and previous review state...');
  const collected = await runStage('discussions', () =>
    collectPullRequestDiscussions(github, prNumber),
  );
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
  log.info(
    `[3/7] Collected ${collected.discussions.length} human discussion(s); previous state: ${previousState ? `found (${previousState.findings.length} finding(s), last SHA ${previousState.lastReviewedHeadSha.slice(0, 7)})` : 'none'}.`,
  );

  // Step 4: Diff & Layer 1 Incremental Planning
  log.info('[4/7] Fetching PR files and planning review scope...');
  const { allPrFiles, plan } = await runStage('planning', async () => {
    const files = await github.listPullRequestFiles(prNumber);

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

    const computedPlan = planIncrementalReview({
      previousState,
      currentHeadSha: analyzedHeadSha,
      allPrFiles: files,
      deltaFiles,
      discussions: collected.discussions,
      forceFullReview,
      config,
    });

    return { allPrFiles: files, plan: computedPlan };
  });
  void allPrFiles;
  log.info(
    `[4/7] Plan ready (mode: ${plan.isFullReview ? 'full' : 'incremental'}, reviewable PR files: ${plan.prFilePaths.size}, files to review: ${plan.filesToReview.length}, skipped by budget: ${plan.skippedFiles.length}, findings to revalidate: ${plan.findingsToRevalidate.length}, new discussions: ${plan.newDiscussions.length}).`,
  );

  const hasReviewStarted = previousState !== null || collected.existingSummaryComment !== null;
  const minFiles = config.limits.minFiles;
  if (!hasReviewStarted && minFiles !== undefined && plan.prFilePaths.size < minFiles) {
    const summary = `Review skipped: PR has ${plan.prFilePaths.size} reviewable file(s), below configured minFiles (${minFiles}).`;
    log.info(summary);
    return {
      status: 'skipped',
      findingsCount: 0,
      openFindingsCount: 0,
      summary,
      shouldFailJob: false,
    };
  }

  if (!plan.shouldCallAI) {
    const previousFindings = previousState?.findings ?? [];
    const openCount = previousFindings.filter((f) => f.status === 'open').length;
    const shouldFailJob = shouldFailForOpenFindings(previousFindings, config.review.failOn);
    log.info(
      `No actionable diff changes, affected findings, or relevant human discussions. Skipping AI call (open findings: ${openCount}, shouldFail: ${shouldFailJob}).`,
    );
    return {
      status: 'skipped_no_changes',
      findingsCount: 0,
      openFindingsCount: openCount,
      summary: 'No actionable changes to review.',
      shouldFailJob,
    };
  }

  // Step 5: Targeted Context Enrichment (±N lines at headSha) ONLY for findings under revalidation
  const aiResponse = await runStage('ai-inference', async () => {
    const snippetsByFindingId = new Map<string, string>();
    const fileContentCache = new Map<string, string | null>();

    if (plan.findingsToRevalidate.length > 0) {
      log.info(
        `[5/7] Loading context snippets for ${plan.findingsToRevalidate.length} finding(s) under revalidation...`,
      );
    }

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

    const aiStartMs = Date.now();
    log.info(
      `[5/7] Requesting AI review (model: ${config.model}, files: ${plan.filesToReview.length}, revalidations: ${plan.findingsToRevalidate.length})...`,
    );
    const response = await aiProvider.generateReview({
      systemPrompt,
      userPrompt,
      model: config.model,
      timeoutMs: 120_000,
    });
    const elapsedSec = ((Date.now() - aiStartMs) / 1000).toFixed(1);
    const usageSuffix =
      response.usage?.totalTokens !== undefined ? `, tokens: ${response.usage.totalTokens}` : '';
    log.info(
      `[5/7] AI review received in ${elapsedSec}s (new findings: ${response.parsed.newFindings.length}, revalidations: ${response.parsed.revalidations.length}${usageSuffix}).`,
    );
    return response;
  });

  // Step 6: Validation, Fingerprinting & 5-State Reconciliation
  const previousFindings: PersistedFinding[] = previousState?.findings ?? [];
  const revalidatedIds = new Set(plan.findingsToRevalidate.map((f) => f.id));

  let reconciled;
  try {
    reconciled = reconcileFindings({
      previousFindings,
      aiPayload: aiResponse.parsed,
      validInlineLinesByFile: plan.validInlineLinesByFile,
      prFilePaths: plan.prFilePaths,
      revalidatedIds,
      currentHeadSha: analyzedHeadSha,
      config,
    });
  } catch (err) {
    throw new PipelineStageError('reconcile', err);
  }
  log.info(
    `[6/7] Reconciled findings (new: ${reconciled.newFindingsCount}, inline: ${reconciled.newInlineFindings.length}, summary-only: ${reconciled.newSummaryOnlyFindings.length}, open: ${reconciled.openFindingsCount}, fail-on: ${config.review.failOn}, shouldFail: ${reconciled.shouldFailJob}).`,
  );

  // Step 7: Stale HEAD Guard before any write API call
  log.info('[7/7] Verifying PR head and publishing review...');
  const publishedOrAborted = await runStage('publish', async () => {
    if (!dryRun) {
      const latestPr = await github.getPullRequest(prNumber);
      if (latestPr.headSha !== analyzedHeadSha) {
        log.warning(
          `PR head moved during review (${analyzedHeadSha.slice(0, 7)} -> ${latestPr.headSha.slice(0, 7)}); aborting publish to avoid stale state.`,
        );
        return { aborted: true as const };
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
    return { aborted: false as const, published };
  });

  if (publishedOrAborted.aborted) {
    return {
      status: 'aborted_stale_head',
      findingsCount: 0,
      openFindingsCount: previousFindings.filter((f) => f.status === 'open').length,
      summary: 'PR head moved during review; publish aborted.',
      shouldFailJob: false,
    };
  }

  const { published } = publishedOrAborted;
  const totalSec = ((Date.now() - runStartMs) / 1000).toFixed(1);
  log.info(
    `[7/7] Review published successfully in ${totalSec}s (inline comments: ${published.renderedInlineComments.length}, summary: ${collected.existingSummaryComment ? 'updated' : 'created'}).`,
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
