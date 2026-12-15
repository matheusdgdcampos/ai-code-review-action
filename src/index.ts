import * as core from '@actions/core';
import * as github from '@actions/github';
import { OpenCodeProvider } from './ai/opencode-provider.js';
import { OctokitGitHubClient } from './github/client.js';
import { formatSafeFailure, PipelineStageError } from './logging/safe-error.js';
import { runReviewOrchestrator } from './review/orchestrator.js';
import { parseOpenCodeApiProtocol, type ActionInputs, type ReviewStatus } from './types.js';

function setActionOutputs(
  status: ReviewStatus,
  findingsCount: number,
  openFindingsCount: number,
  summary: string,
): void {
  core.setOutput('review-status', status);
  core.setOutput('findings-count', String(findingsCount));
  core.setOutput('open-findings-count', String(openFindingsCount));
  core.setOutput('summary', summary);
}

async function run(): Promise<void> {
  const apiKey = process.env.OPENCODE_API_KEY?.trim() ?? '';
  if (apiKey) {
    core.setSecret(apiKey);
  }

  const context = github.context;
  if (context.eventName !== 'pull_request' || !context.payload.pull_request) {
    core.setFailed(
      `This action only supports 'pull_request' events (received '${context.eventName}').`,
    );
    return;
  }

  const prPayload = context.payload.pull_request as {
    number: number;
    head?: { repo?: { fork?: boolean; full_name?: string } };
    base?: { repo?: { full_name?: string } };
  };

  const isFork =
    prPayload.head?.repo?.fork === true ||
    (prPayload.head?.repo?.full_name !== undefined &&
      prPayload.base?.repo?.full_name !== undefined &&
      prPayload.head.repo.full_name !== prPayload.base.repo.full_name);

  if (!apiKey) {
    if (isFork) {
      core.warning(
        '[stage:init] AI provider credentials are not available for this fork pull request. Skipping AI review cleanly.',
      );
      setActionOutputs('skipped', 0, 0, 'Skipped on fork PR without AI provider credentials.');
      return;
    }
    core.error(
      '[stage:init] AI review cannot start: required AI provider credentials are missing.',
    );
    setActionOutputs('failed', 0, 0, '[stage:init] Required AI provider credentials are missing.');
    core.setFailed(
      'AI Code Review failed: [stage:init] Required AI provider credentials are missing.',
    );
    return;
  }

  const inputs: ActionInputs = {
    githubToken:
      core.getInput('github-token', { required: false }) || process.env.GITHUB_TOKEN || '',
    model: core.getInput('model', { required: true }),
    opencodeBaseUrl: core.getInput('opencode-base-url', { required: false }) || undefined,
    opencodeApiProtocol: core.getInput('opencode-api-protocol', { required: false }) || undefined,
    reviewProfile: core.getInput('review-profile', { required: false }) || undefined,
    reviewConfig: core.getInput('review-config', { required: false }) || '.code-review/config.json',
    language: core.getInput('language', { required: false }) || undefined,
    commentInline: core.getInput('comment-inline', { required: false }) || undefined,
    failOn: core.getInput('fail-on', { required: false }) || undefined,
    maxFindings: core.getInput('max-findings', { required: false }) || undefined,
  };

  if (!inputs.githubToken) {
    core.error('[stage:init] AI review cannot start: GitHub authentication token is missing.');
    setActionOutputs('failed', 0, 0, '[stage:init] GitHub authentication token is missing.');
    core.setFailed('AI Code Review failed: [stage:init] GitHub authentication token is missing.');
    return;
  }

  core.setSecret(inputs.githubToken);

  const logger = {
    info: (msg: string) => core.info(msg),
    warning: (msg: string) => core.warning(msg),
  };

  try {
    let apiProtocol;
    try {
      apiProtocol = parseOpenCodeApiProtocol(inputs.opencodeApiProtocol);
    } catch (err) {
      throw new PipelineStageError('config', err);
    }

    core.info(
      `Starting AI Code Review for PR #${prPayload.number} (model: ${inputs.model.trim()}, protocol: ${apiProtocol}).`,
    );

    const ghClient = new OctokitGitHubClient(
      inputs.githubToken,
      context.repo.owner,
      context.repo.repo,
    );
    const aiProvider = new OpenCodeProvider({
      apiKey,
      baseUrl: inputs.opencodeBaseUrl,
      apiProtocol,
      logger,
    });

    const result = await runReviewOrchestrator({
      github: ghClient,
      aiProvider,
      inputs,
      prNumber: prPayload.number,
      logger,
    });

    setActionOutputs(result.status, result.findingsCount, result.openFindingsCount, result.summary);

    await core.summary
      .addHeading('OpenCode AI Code Review', 2)
      .addTable([
        [
          { data: 'Status', header: true },
          { data: 'New Findings', header: true },
          { data: 'Open Findings', header: true },
        ],
        [result.status, String(result.findingsCount), String(result.openFindingsCount)],
      ])
      .addRaw(`\n\n${result.summary}\n`)
      .write();

    if (result.shouldFailJob) {
      core.setFailed(
        `OpenCode AI Code Review failed: ${result.openFindingsCount} active open finding(s) met or exceeded fail-on threshold.`,
      );
    }
  } catch (err: unknown) {
    const safe = formatSafeFailure(err, [apiKey, inputs.githubToken]);
    const stageTag = safe.stage ? `[stage:${safe.stage}] ` : '';
    const fullMsg = `${stageTag}${safe.message} (category: ${safe.category})`;
    core.error(fullMsg);
    setActionOutputs('failed', 0, 0, `${stageTag}${safe.message}`);
    core.setFailed(`AI Code Review failed: ${fullMsg}`);
  }
}

run().catch((err: unknown) => {
  const safe = formatSafeFailure(err);
  const stageTag = safe.stage ? `[stage:${safe.stage}] ` : '';
  const fullMsg = `${stageTag}${safe.message} (category: ${safe.category})`;
  core.error(fullMsg);
  setActionOutputs('failed', 0, 0, `${stageTag}${safe.message}`);
  core.setFailed(`AI Code Review failed: ${fullMsg}`);
});
