# Architecture Overview

This document describes the architecture, data flow, state management, and security boundaries of **OpenCode AI Code Review GitHub Action** (`code-review-gh-actions`). It is designed as a fast reference for both human developers and AI coding agents.

---

## 1. Core Architectural Principles

1. **Zero-Checkout Execution**: Runs entirely via the GitHub REST API (`@actions/github` / Octokit) on `node24` (`dist/index.js`). No `actions/checkout` is required.
2. **Two-Layer Cost Control**:
   - **Layer 1 (Deterministic)**: Parses diffs, applies exclusion globs and file/char budgets, filters already-processed human discussions, and determines whether actionable work exists. If not, exits early (`skipped_no_changes`) with zero LLM cost.
   - **Layer 2 (AI Inference)**: Invoked only when there are modified reviewable files, open findings requiring revalidation, or new relevant human discussions.
3. **Stateless Persistence**: PR review state is stored inside a single upserted PR summary comment using a hidden HTML marker (`<!-- opencode-review-state:v1 ... -->`), avoiding external databases or workflow artifacts.
4. **5-State Finding Lifecycle**: Findings are deterministically fingerprinted and tracked across commits through `open`, `fixed`, `dismissed`, `stale`, and `needs_review`.
5. **Security by Default**: Strict separation between trusted configuration (`baseSha`, workflow inputs, `process.env`) and untrusted PR inputs (diffs, human comments).

---

## 2. Component Architecture

```mermaid
flowchart TD
    GHEvent["GitHub pull_request Event"] --> Entry["src/index.ts (Entrypoint & Env/Fork Guard)"]
    Entry --> Orch["src/review/orchestrator.ts (Pipeline Coordinator)"]

    subgraph ConfigLayer["Configuration & Profiles"]
        Loader["src/config/loader.ts"]
        Prompts["prompts/*.md (default, security, architecture)"]
        Loader --> Prompts
    end

    subgraph GitHubLayer["GitHub API Integration"]
        GHClient["src/github/client.ts (Octokit Wrapper)"]
        Disc["src/github/discussions.ts (Human Comment Filter)"]
        Pub["src/github/publisher.ts (Inline & Summary Publisher)"]
    end

    subgraph StateLayer["Stateless Persistence"]
        Store["src/state/store.ts (HTML State Codec)"]
    end

    subgraph Layer1["Layer 1: Deterministic Planning"]
        Diff["src/review/diff.ts (Parser, Budgets, Snippets)"]
        Planner["src/review/planner.ts (Incremental Plan)"]
        Planner --> Diff
    end

    subgraph Layer2["Layer 2: AI Inference"]
        PromptBuilder["src/review/prompt.ts (XML-Isolated Prompt)"]
        AIProvider["src/ai/opencode-provider.ts (Vercel AI SDK)"]
        OpenCodeAPI["OpenCode Go API (openai | anthropic | google)"]
        AIProvider --> OpenCodeAPI
    end

    subgraph ReconcileLayer["Reconciliation"]
        Reconciler["src/review/reconciler.ts (5-State Lifecycle)"]
        FP["src/review/fingerprint.ts (Deterministic Hashing)"]
        Reconciler --> FP
    end

    Orch --> Loader
    Orch --> GHClient
    Orch --> Disc
    Orch --> Store
    Orch --> Planner
    Orch --> PromptBuilder
    Orch --> AIProvider
    Orch --> Reconciler
    Orch --> Pub
    Pub --> Store
    Pub --> GHClient
    Loader --> GHClient
```

---

## 3. End-to-End Execution Flow

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub Actions / API
    participant Entry as src/index.ts
    participant Orch as orchestrator.ts
    participant L1 as Layer 1 (loader, discussions, store, planner)
    participant L2 as Layer 2 (prompt, opencode-provider)
    participant Rec as reconciler.ts
    participant Pub as publisher.ts

    GH->>Entry: pull_request event (opened / synchronize / reopened)
    Entry->>Entry: Mask OPENCODE_API_KEY via core.setSecret()
    alt Missing API key on Fork PR
        Entry-->>GH: Warn & exit 0 (review-status=skipped)
    else Missing API key on Internal PR
        Entry-->>GH: Fail job (review-status=failed)
    end

    Entry->>Orch: runReviewOrchestrator(deps)
    Orch->>GH: Step 1: getPullRequest(prNumber) -> baseSha, headSha
    Orch->>L1: Step 2: loadConfigAndProfile(inputs, baseSha)
    alt config.enabled === false
        Orch-->>Entry: status=skipped
    end

    Orch->>L1: Step 3: collectPullRequestDiscussions() & parseReviewState()
    Note over L1: If HTML state is corrupted, log warning,<br/>recover inline IDs, and force full review.

    Orch->>GH: Step 4: listPullRequestFiles() & compareCommits(lastSha, headSha)
    Orch->>L1: planIncrementalReview(state, files, delta, discussions, config)
    alt !hasReviewStarted && limits.minFiles && prFilePaths.size < minFiles
        Orch-->>Entry: status=skipped (Below minFiles threshold, Zero LLM cost)
    else !plan.shouldCallAI
        Orch-->>Entry: status=skipped_no_changes (Zero LLM cost; evaluates fail-on against open findings)
    end

    loop For each finding in findingsToRevalidate
        Orch->>GH: Step 5: getFileContentAtRef(file, headSha)
        Orch->>Orch: extractContextSnippet(±N lines)
    end

    Orch->>L2: buildReviewPrompt() (XML-isolated diffs & discussions)
    L2->>L2: OpenCodeProvider.generateReview() -> Zod validate AIReviewPayload
    Orch->>Rec: Step 6: reconcileFindings(prev, aiPayload, validLines, config)

    Orch->>GH: Step 7 (Stale HEAD Guard): getPullRequest(prNumber)
    alt latestPr.headSha !== analyzedHeadSha
        Orch-->>Entry: status=aborted_stale_head (Abort publish)
    end

    Orch->>Pub: publishReview(reconciled, summary, inlineComments)
    Pub->>GH: Post inline PR review comments (valid diff lines only)
    Pub->>GH: Upsert single Summary Comment with serialized HTML state
    Orch-->>Entry: OrchestratorResult (status, counts, shouldFailJob)
    Entry->>GH: Set outputs, write Job Summary, fail job if threshold met
```

---

## 4. 5-State Finding Lifecycle

Every finding receives a stable sequential ID (`finding-001`, `finding-002`, ...) and a deterministic fingerprint derived from normalized file path, category, and issue text (`src/review/fingerprint.ts`).

```mermaid
stateDiagram-v2
    [*] --> open: New finding discovered by AI
    open --> fixed: Code change resolves the issue
    open --> dismissed: Human discussion provides valid justification
    open --> stale: Target file or code removed / no longer applicable
    open --> needs_review: Ambiguous fix or unresolved discussion
    needs_review --> open: Issue confirmed still present
    needs_review --> fixed: Issue confirmed resolved
    needs_review --> dismissed: Human justification accepted
    needs_review --> stale: Code removed
```

- **No silent drops**: If the AI omits a revalidated finding from `revalidations[]`, `reconciler.ts` preserves it in its previous state instead of dropping it.
- **Deduplication**: New findings matching an active (`open`, `needs_review`) or `dismissed` fingerprint are suppressed.
- **Inline line validation**: Inline comments are only attached to right-side diff lines validated by `parsePatchValidLines()` (`src/review/diff.ts`); findings outside valid diff lines remain in the summary comment.

---

## 5. Subsystem Breakdown

| Subsystem                  | Key Files                                               | Responsibility                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Entrypoint**             | `src/index.ts`                                          | Validates `pull_request` event, masks `OPENCODE_API_KEY`, handles fork PR graceful skip, wires `OctokitGitHubClient` + `OpenCodeProvider`, writes Action outputs & Job Summary, enforces `fail-on` exit status.                                                                                                                    |
| **Config & Profiles**      | `src/config/loader.ts`, `prompts/*.md`                  | Resolves configuration with strict precedence: `workflow inputs` > `.code-review/config.json` (at `baseSha`) > defaults. Loads built-in (`default`, `security`, `architecture`) or custom `.code-review/profiles/<name>.md` (at `baseSha`).                                                                                        |
| **Discussions & State**    | `src/github/discussions.ts`, `src/state/store.ts`       | Collects human PR comments, review bodies, and review threads; ignores bot/action comments; serializes/parses `ReviewState` inside `<!-- opencode-review-state:v1 ... -->` with bounded history and corruption fallback.                                                                                                           |
| **Layer 1 Planner & Diff** | `src/review/diff.ts`, `src/review/planner.ts`           | Filters files via `picomatch` exclusion globs, enforces `maxFiles` and `maxDiffChars` budgets, computes valid right-side inline lines, selects incremental delta vs. full PR diff (falling back to full diff on force-push/rebase), and identifies affected open findings.                                                         |
| **Layer 2 Prompt & AI**    | `src/review/prompt.ts`, `src/ai/opencode-provider.ts`   | Builds XML-delimited prompts separating instructions from untrusted PR data. Routes requests via Vercel AI SDK adapters (`openai`, `anthropic`, `google`), attaches `x-opencode-session` header, retries transient failures, sanitizes secrets from error messages, and validates responses against `AIReviewPayloadSchema` (Zod). |
| **Reconciliation**         | `src/review/reconciler.ts`, `src/review/fingerprint.ts` | Merges previous findings, AI revalidations, and new findings; filters by allowed categories/severities and `maxFindings`; computes `shouldFailJob` against `fail-on` severity threshold.                                                                                                                                           |
| **Publisher**              | `src/github/publisher.ts`                               | Renders localized (`pt-BR`, `en`, `es`) summary and inline comments with `<!-- opencode-review-inline:<id> -->` markers, posts inline review comments, and upserts the single summary comment.                                                                                                                                     |

---

## 6. Security Architecture & Trust Boundaries

| Boundary                        | Enforcement Mechanism                                                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Secret Isolation**            | `OPENCODE_API_KEY` is read strictly from `process.env`, masked via `core.setSecret()`, never accepted in `action.yml` inputs, and redacted from provider error strings.                           |
| **Trusted Config Source**       | `.code-review/config.json` and custom `.code-review/profiles/*.md` are fetched exclusively at `prMetadata.baseSha` to prevent PR authors from altering review rules or injecting prompts.         |
| **Prompt Injection Mitigation** | PR titles, descriptions, diffs, code snippets, and human discussions are wrapped in explicit XML tags as untrusted data (`src/review/prompt.ts`).                                                 |
| **Race Condition Protection**   | Before any GitHub write call, the **Stale HEAD Guard** re-fetches `head.sha`; if new commits arrived mid-run, publishing aborts cleanly (`aborted_stale_head`).                                   |
| **Fork PR Safety**              | Fork PRs without `OPENCODE_API_KEY` exit cleanly (`0`) with `review-status=skipped` instead of failing CI.                                                                                        |
| **Safe CI Failure Diagnostics** | Pipeline failures are tagged by stage (`src/logging/safe-error.ts`) and strictly sanitized: env var names, credentials, raw upstream HTTP bodies, custom URLs, and stack traces are never logged. |
