import { readFileSync } from 'node:fs';
import { OpenCodeProvider } from '../src/ai/opencode-provider.js';
import type { AIProvider } from '../src/ai/provider.js';
import { OctokitGitHubClient, type GitHubClient } from '../src/github/client.js';
import { runReviewOrchestrator } from '../src/review/orchestrator.js';
import { parseOpenCodeApiProtocol, type ActionInputs, type PullRequestFile } from '../src/types.js';

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token?.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function parseUnifiedDiffFixture(rawDiff: string): PullRequestFile[] {
  const files: PullRequestFile[] = [];
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const header = lines[0] ?? '';
    const bMatch = header.match(/\sb\/(.+)$/);
    const filename = bMatch?.[1]?.trim() || 'unknown.ts';

    const hunkIdx = lines.findIndex((l) => l.startsWith('@@ '));
    const patch = hunkIdx >= 0 ? lines.slice(hunkIdx).join('\n') : '';

    files.push({
      filename,
      status: 'modified',
      additions: lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length,
      deletions: lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length,
      changes: 1,
      patch,
    });
  }

  return files;
}

function createFixtureGitHubClient(diffFiles: PullRequestFile[]): GitHubClient {
  return {
    async getPullRequest(prNumber) {
      return {
        number: prNumber,
        title: 'Local fixture dry-run PR',
        body: 'Dry-run evaluation against local diff fixture.',
        author: 'local-dev',
        baseRef: 'main',
        baseSha: '0000000',
        headRef: 'feat/dry-run',
        headSha: '1111111',
        isFork: false,
      };
    },
    async listPullRequestFiles() {
      return diffFiles;
    },
    async compareCommits() {
      return { files: diffFiles, fallbackToFull: false };
    },
    async getFileContentAtRef() {
      return null;
    },
    async listReviewComments() {
      return [];
    },
    async listReviews() {
      return [];
    },
    async listIssueComments() {
      return [];
    },
    async createPullRequestReview() {
      throw new Error('dry-run must not call createPullRequestReview');
    },
    async listCommentsForReview() {
      return [];
    },
    async createIssueComment() {
      throw new Error('dry-run must not call createIssueComment');
    },
    async updateIssueComment() {
      throw new Error('dry-run must not call updateIssueComment');
    },
  };
}

function createMockAIProvider(files: PullRequestFile[]): AIProvider {
  const firstFile = files[0]?.filename ?? 'src/example.ts';
  return {
    async generateReview() {
      return {
        rawText: '{}',
        parsed: {
          summary: 'Revisao simulada concluida para validacao local.',
          newFindings: [
            {
              severity: 'high',
              category: 'security',
              file: firstFile,
              line: 16,
              symbolOrAnchor: 'updateUserRole',
              title: 'Falta verificacao de permissao administrativa',
              description:
                'A funcao altera o cargo do usuario alvo sem validar se actorId possui permissao de administrador.',
              suggestion: 'Verificar o papel do ator antes de chamar repo.updateRole.',
            },
          ],
          revalidations: [],
        },
      };
    },
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const fixturePath = typeof args.fixture === 'string' ? args.fixture : undefined;
  const repoArg = typeof args.repo === 'string' ? args.repo : undefined;
  const prArg = typeof args.pr === 'string' ? Number.parseInt(args.pr, 10) : undefined;
  const useMock = args.mock === true;

  if (!fixturePath && !(repoArg && prArg)) {
    console.error(
      'Usage:\n  npm run dry-run -- --fixture tests/fixtures/sample.diff [--mock] [--protocol openai|anthropic|google]\n  npm run dry-run -- --repo owner/name --pr 123 [--mock] [--protocol openai|anthropic|google]',
    );
    process.exit(1);
  }

  let githubClient: GitHubClient;
  let prNumber = 1;
  let fixtureFiles: PullRequestFile[] = [];

  if (fixturePath) {
    const rawDiff = readFileSync(fixturePath, 'utf8');
    fixtureFiles = parseUnifiedDiffFixture(rawDiff);
    githubClient = createFixtureGitHubClient(fixtureFiles);
  } else {
    const [owner, repo] = (repoArg ?? '').split('/');
    const ghToken = process.env.GITHUB_TOKEN?.trim();
    if (!owner || !repo || !prArg || !ghToken) {
      console.error(
        'For --repo/--pr mode, --repo owner/name, --pr <number>, and GITHUB_TOKEN env are required.',
      );
      process.exit(1);
    }
    prNumber = prArg;
    githubClient = new OctokitGitHubClient(ghToken, owner, repo);
  }

  const apiProtocol = parseOpenCodeApiProtocol(
    (typeof args.protocol === 'string' ? args.protocol : undefined) ??
      process.env.OPENCODE_API_PROTOCOL,
  );

  let aiProvider: AIProvider;
  if (useMock) {
    aiProvider = createMockAIProvider(fixtureFiles);
  } else {
    const apiKey = process.env.OPENCODE_API_KEY?.trim();
    if (!apiKey) {
      console.error('OPENCODE_API_KEY is required unless --mock is passed.');
      process.exit(1);
    }
    aiProvider = new OpenCodeProvider({
      apiKey,
      baseUrl: process.env.OPENCODE_BASE_URL,
      apiProtocol,
    });
  }

  const inputs: ActionInputs = {
    githubToken: process.env.GITHUB_TOKEN ?? 'dry-run-token',
    model:
      (typeof args.model === 'string' ? args.model : undefined) ||
      process.env.OPENCODE_MODEL ||
      'kimi-k2.5',
    opencodeApiProtocol: apiProtocol,
    reviewProfile: typeof args.profile === 'string' ? args.profile : undefined,
    reviewConfig: '.code-review/config.json',
    language: typeof args.language === 'string' ? args.language : undefined,
  };

  const result = await runReviewOrchestrator({
    github: githubClient,
    aiProvider,
    inputs,
    prNumber,
    dryRun: true,
  });

  console.log('=== DRY RUN RESULT ===');
  console.log(`Status: ${result.status}`);
  console.log(`New findings: ${result.findingsCount} | Open findings: ${result.openFindingsCount}`);
  console.log(`Should fail job: ${result.shouldFailJob}`);
  console.log('\n=== INLINE COMMENTS ===');
  console.log(JSON.stringify(result.renderedInlineComments ?? [], null, 2));
  console.log('\n=== SUMMARY COMMENT ===');
  console.log(result.renderedSummaryComment ?? '(none)');
  console.log('\n=== STATE JSON ===');
  console.log(JSON.stringify(result.finalState ?? {}, null, 2));
}

main().catch((err: unknown) => {
  console.error('Dry run failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
