import architecturePrompt from '../../prompts/architecture.md';
import defaultPrompt from '../../prompts/default.md';
import securityPrompt from '../../prompts/security.md';
import type { GitHubClient } from '../github/client.js';
import {
  FailOnSchema,
  LanguageSchema,
  parseOpenCodeApiProtocol,
  RepoConfigSchema,
  type ActionInputs,
  type RepoConfig,
  type ResolvedConfig,
} from '../types.js';

const BUILTIN_PROFILES: Record<string, string> = {
  default: defaultPrompt,
  security: securityPrompt,
  architecture: architecturePrompt,
};

function parseOptionalBoolean(raw: string | undefined, fieldName: string): boolean | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid boolean value for input '${fieldName}': '${raw}'`);
}

function parseOptionalInt(raw: string | undefined, fieldName: string): number | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  if (Number.isNaN(n) || String(n) !== raw.trim()) {
    throw new Error(`Invalid integer value for input '${fieldName}': '${raw}'`);
  }
  return n;
}

export interface LoadedConfigResult {
  config: ResolvedConfig;
  profileContent: string;
}

/**
 * Loads repository `.code-review/config.json` and optional custom profile from `baseSha` (never headSha),
 * merges with precedence: workflow inputs > repo config > Action defaults, and validates via Zod.
 */
export async function loadConfigAndProfile(
  inputs: ActionInputs,
  github: Pick<GitHubClient, 'getFileContentAtRef'>,
  baseSha: string,
): Promise<LoadedConfigResult> {
  const configPath = inputs.reviewConfig.trim() || '.code-review/config.json';

  let rawRepoConfig: Record<string, unknown> = {};
  const rawConfigFile = await github.getFileContentAtRef(configPath, baseSha);
  if (rawConfigFile !== null) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawConfigFile);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in ${configPath} at base SHA ${baseSha}: ${msg}`);
    }

    // Validate repo config alone first so invalid repo files fail clearly.
    const repoCheck = RepoConfigSchema.safeParse(parsedJson);
    if (!repoCheck.success) {
      const details = repoCheck.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      throw new Error(`Invalid schema in ${configPath}: ${details}`);
    }
    rawRepoConfig = parsedJson as Record<string, unknown>;
  }

  const baseRepoConfig: RepoConfig = RepoConfigSchema.parse(rawRepoConfig);

  const inputLanguage = inputs.language?.trim();
  const inputProfile = inputs.reviewProfile?.trim();
  const inputCommentInline = parseOptionalBoolean(inputs.commentInline, 'comment-inline');
  const inputFailOn = inputs.failOn?.trim();
  const inputMaxFindings = parseOptionalInt(inputs.maxFindings, 'max-findings');

  const mergedCandidate: RepoConfig = {
    ...baseRepoConfig,
    language: inputLanguage ? LanguageSchema.parse(inputLanguage) : baseRepoConfig.language,
    review: {
      ...baseRepoConfig.review,
      profile: inputProfile || baseRepoConfig.review.profile,
      commentInline: inputCommentInline ?? baseRepoConfig.review.commentInline,
      failOn: inputFailOn ? FailOnSchema.parse(inputFailOn) : baseRepoConfig.review.failOn,
      maxFindings: inputMaxFindings ?? baseRepoConfig.review.maxFindings,
    },
  };

  // Re-validate merged config to enforce bounds (e.g. maxFindings 1..100).
  const validated = RepoConfigSchema.parse(mergedCandidate);

  const config: ResolvedConfig = {
    ...validated,
    model: inputs.model.trim(),
    opencodeBaseUrl: inputs.opencodeBaseUrl?.trim() || undefined,
    opencodeApiProtocol: parseOpenCodeApiProtocol(inputs.opencodeApiProtocol),
    reviewConfigPath: configPath,
  };

  const profileName = config.review.profile;
  if (!/^[a-zA-Z0-9_-]+$/.test(profileName)) {
    throw new Error(
      `Invalid review profile name '${profileName}'. Allowed characters: letters, numbers, '-', '_'.`,
    );
  }

  const customProfilePath = `.code-review/profiles/${profileName}.md`;
  const customProfile = await github.getFileContentAtRef(customProfilePath, baseSha);
  const profileContent = customProfile ?? BUILTIN_PROFILES[profileName];

  if (!profileContent) {
    const available = Object.keys(BUILTIN_PROFILES).join(', ');
    throw new Error(
      `Review profile '${profileName}' not found at ${customProfilePath} (baseSha) and is not a built-in profile (${available}).`,
    );
  }

  return { config, profileContent };
}
