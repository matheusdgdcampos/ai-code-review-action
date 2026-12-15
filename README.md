# OpenCode AI Code Review GitHub Action

Incremental, discussion-aware AI code review GitHub Action powered by **OpenCode Go** via the **Vercel AI SDK** (`node24`, zero `actions/checkout` required).

## Architecture Overview

1. **Two-Layer Cost Control**: Layer 1 deterministically parses diffs, applies exclusion globs and budgets, tracks processed human discussions, and selects only modified files or affected open findings. Layer 2 calls OpenCode Go only when there is actionable work.
2. **Stateless Persistence**: PR state is stored inside a single upserted Summary Comment via a hidden HTML block (`<!-- opencode-review-state:v1 ... -->`).
3. **5-State Finding Lifecycle**: Every finding is tracked across commits as `open`, `fixed`, `dismissed`, `stale`, or `needs_review`.
4. **Security by Default**: No `actions/checkout` required, `OPENCODE_API_KEY` is read strictly from `env` and masked via `core.setSecret()`, `.code-review/*` files are read exclusively from `baseSha`, human comments and diffs are XML-isolated as untrusted data, and a Stale HEAD Guard aborts publishing if `head.sha` changes mid-run.

## Quickstart Consumer Workflow

Create `.github/workflows/ai-code-review.yml` in your repository:

```yaml
name: AI Code Review

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: code-review-${{ github.event.pull_request.number }}
  cancel-in-progress: false

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Run OpenCode AI Code Review
        uses: <OWNER>/<REPO>@v1
        env:
          OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
        with:
          model: kimi-k2.5
          language: pt-BR
          review-profile: default
          fail-on: critical
```

### Setting `OPENCODE_API_KEY`

1. In the OpenCode Console, generate an API key with **model-calling / inference permission** enabled (otherwise OpenCode Go returns HTTP `403`: `This API key can't call models`).
2. Go to your repository (or organization) **Settings > Secrets and variables > Actions**.
3. Create a new secret named `OPENCODE_API_KEY` with your OpenCode Go API key.
4. Never pass `OPENCODE_API_KEY` under `with:`; always pass it under `env:`. The Action automatically generates and sends the required `x-opencode-session` header per review run.

## Inputs (`action.yml`)

| Input                   | Required | Default                            | Description                                                                                                               |
| ----------------------- | -------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `github-token`          | No       | `${{ github.token }}`              | GitHub token with `contents:read` and `pull-requests:write`.                                                              |
| `model`                 | **Yes**  | -                                  | OpenCode Go model identifier (e.g., `kimi-k2.5`; optional `opencode-go/` prefix is normalized).                           |
| `opencode-base-url`     | No       | `https://opencode.ai/inference/go` | Optional override for the OpenCode Go API base URL.                                                                       |
| `opencode-api-protocol` | No       | `openai`                           | OpenCode Go API protocol adapter: `openai` (`/openai/v1`), `anthropic` (`/anthropic/v1`), or `google` (`/google/v1beta`). |
| `review-profile`        | No       | `default`                          | Profile name (`default`, `security`, `architecture`, or custom `.code-review/profiles/<name>.md`).                        |
| `review-config`         | No       | `.code-review/config.json`         | Path to repository JSON config file (read from `baseSha`).                                                                |
| `language`              | No       | `pt-BR`                            | Review output language (`pt-BR`, `en`, `es`).                                                                             |
| `comment-inline`        | No       | `true`                             | Publish inline PR review comments for new findings on valid diff lines.                                                   |
| `fail-on`               | No       | `critical`                         | Minimum severity of active `open` findings that fails the job (`critical`, `high`, `medium`, `low`, `none`).              |
| `max-findings`          | No       | `30`                               | Maximum number of active findings reported.                                                                               |

## Outputs

| Output                | Description                                                                      |
| --------------------- | -------------------------------------------------------------------------------- |
| `review-status`       | `completed`, `skipped`, `skipped_no_changes`, `aborted_stale_head`, or `failed`. |
| `findings-count`      | Number of new findings discovered in this run.                                   |
| `open-findings-count` | Total number of active `open` findings after reconciliation.                     |
| `summary`             | Concise review summary text.                                                     |

## Repository Configuration (`.code-review/config.json`)

Precedence order (highest to lowest): **workflow inputs** > **`.code-review/config.json` (from `baseSha`)** > **Action defaults**.

```json
{
  "enabled": true,
  "language": "pt-BR",
  "review": {
    "profile": "default",
    "categories": ["bugs", "security", "performance", "architecture", "code-quality", "tests"],
    "severities": ["critical", "high", "medium", "low"],
    "maxFindings": 30,
    "failOn": "critical",
    "commentInline": true,
    "includeSuggestions": true
  },
  "limits": {
    "maxFiles": 40,
    "maxDiffChars": 80000,
    "contextSnippetLines": 20
  },
  "exclude": [
    "**/*.lock",
    "**/package-lock.json",
    "**/yarn.lock",
    "**/pnpm-lock.yaml",
    "**/dist/**",
    "**/build/**",
    "**/generated/**",
    "**/*.min.js",
    "**/*.min.css"
  ]
}
```

### Custom Profiles

Create `.code-review/profiles/<name>.md` on your base branch and set `review-profile: <name>`. Built-in profiles are `default`, `security`, and `architecture`.

### Optional Minimum File Threshold (`limits.minFiles`)

You can optionally set `limits.minFiles` (integer `1..200`, `<= limits.maxFiles`) in `.code-review/config.json`. When configured, a new PR only starts AI review if it has at least `minFiles` reviewable files (after applying `exclude` globs and ignoring `removed` files); otherwise the Action exits cleanly with `review-status=skipped`. Once a PR has already started review, subsequent incremental runs continue normally regardless of `minFiles`.

## Fork PR Security & Repository Visibility

- **Fork PRs**: GitHub does not expose repository secrets to `pull_request` workflows from forks. When `OPENCODE_API_KEY` is missing on a fork PR, the Action logs a warning and exits `0` with `review-status=skipped`. On internal PRs, missing `OPENCODE_API_KEY` fails the job.
- **Public vs Private Action Repo**: Keep this Action repository **public** if you want both public and private repositories to consume `@v1` directly. If you keep it private, configure GitHub Actions sharing in your organization/enterprise settings.
- **Versioning**: Pin consumers to `@v1` (floating major tag) or a full 40-character commit SHA for strict supply-chain pinning.

## Local Development & Verification

```bash
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build

# Offline dry-run with sample diff fixture
npm run dry-run -- --fixture tests/fixtures/sample.diff --mock

# Live dry-run with sample diff fixture (optional: --protocol openai|anthropic|google)
OPENCODE_API_KEY=... OPENCODE_MODEL=kimi-k2.5 npm run dry-run -- --fixture tests/fixtures/sample.diff

# Live OpenCode Go API spike (optional: OPENCODE_API_PROTOCOL=openai|anthropic|google)
OPENCODE_API_KEY=... OPENCODE_MODEL=kimi-k2.5 npm run spike
```
