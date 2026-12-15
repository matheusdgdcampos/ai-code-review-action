import { ZodError } from 'zod';
import {
  AIAuthError,
  AIProviderError,
  AIRateLimitError,
  AIResponseFormatError,
} from '../ai/provider.js';

export type PipelineStage =
  | 'init'
  | 'pr-metadata'
  | 'config'
  | 'discussions'
  | 'planning'
  | 'ai-inference'
  | 'reconcile'
  | 'publish';

export class PipelineStageError extends Error {
  public readonly stage: PipelineStage;
  public readonly cause: unknown;

  constructor(stage: PipelineStage, cause: unknown) {
    super(`Stage '${stage}' failed.`);
    this.name = 'PipelineStageError';
    this.stage = stage;
    this.cause = cause;
  }
}

export interface SafeFailureInfo {
  stage?: PipelineStage;
  category: string;
  message: string;
}

const NETWORK_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

export function sanitizeLogText(text: string, secrets: string[] = []): string {
  let out = text;

  for (const secret of secrets) {
    if (secret && secret.trim().length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  out = out.replace(/https?:\/\/\S+/gi, '[REDACTED_URL]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{8,})\b/g,
    '[REDACTED]',
  );
  out = out.replace(/\bsecrets\.[A-Za-z0-9_]+\b/gi, '[REDACTED]');
  out = out.replace(
    /\b(?:[A-Z0-9]+_)*(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)S?\b/g,
    '[REDACTED]',
  );

  return out;
}

function getNumericStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function getNetworkErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null) {
    if ('code' in err && typeof (err as { code?: unknown }).code === 'string') {
      const code = (err as { code: string }).code;
      if (NETWORK_ERROR_CODES.has(code)) return code;
    }
    if ('cause' in err) {
      const cause = (err as { cause?: unknown }).cause;
      if (typeof cause === 'object' && cause !== null && 'code' in cause) {
        const code = (cause as { code?: unknown }).code;
        if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) {
          return code;
        }
      }
    }
  }
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return err.name;
  }
  return undefined;
}

export function formatSafeFailure(err: unknown, secrets: string[] = []): SafeFailureInfo {
  const stage = err instanceof PipelineStageError ? err.stage : undefined;
  const rootErr = err instanceof PipelineStageError ? err.cause : err;

  if (rootErr instanceof AIAuthError) {
    const statusPart = rootErr.statusCode ? ` (HTTP ${rootErr.statusCode})` : '';
    return {
      stage,
      category: 'auth',
      message: `AI provider authentication failed${statusPart}. Verify credentials and access permissions.`,
    };
  }

  if (rootErr instanceof AIRateLimitError) {
    return {
      stage,
      category: 'rate_limit',
      message: 'AI provider rate limit exceeded (HTTP 429). Retry later.',
    };
  }

  if (rootErr instanceof AIResponseFormatError) {
    return {
      stage,
      category: 'ai_response_format',
      message: 'AI provider returned an invalid response format after retry.',
    };
  }

  if (rootErr instanceof AIProviderError) {
    if (/timed out/i.test(rootErr.message)) {
      return {
        stage,
        category: 'ai_provider',
        message: 'AI provider request timed out.',
      };
    }
    if (rootErr.statusCode !== undefined) {
      return {
        stage,
        category: 'ai_provider',
        message: `AI provider request failed (HTTP ${rootErr.statusCode}).`,
      };
    }
    return {
      stage,
      category: 'ai_provider',
      message: 'AI provider request failed.',
    };
  }

  const httpStatus = getNumericStatus(rootErr);
  if (httpStatus !== undefined) {
    if (httpStatus === 401 || httpStatus === 403) {
      return {
        stage,
        category: 'github_auth',
        message: `GitHub API authorization failed (HTTP ${httpStatus}). Verify workflow token permissions.`,
      };
    }
    if (httpStatus === 404) {
      return {
        stage,
        category: 'github_api',
        message: 'GitHub API resource not found (HTTP 404).',
      };
    }
    if (httpStatus === 422) {
      return {
        stage,
        category: 'github_api',
        message: 'GitHub API rejected the request (HTTP 422).',
      };
    }
    if (httpStatus === 429) {
      return {
        stage,
        category: 'github_rate_limit',
        message: 'GitHub API rate limit exceeded (HTTP 429).',
      };
    }
    return {
      stage,
      category: 'github_api',
      message: `GitHub API request failed (HTTP ${httpStatus}).`,
    };
  }

  if (rootErr instanceof ZodError || (stage === 'config' && rootErr instanceof Error)) {
    const rawMsg = rootErr instanceof Error ? rootErr.message : 'Invalid configuration.';
    return {
      stage,
      category: 'config',
      message: sanitizeLogText(rawMsg, secrets).slice(0, 250),
    };
  }

  const netCode = getNetworkErrorCode(rootErr);
  if (netCode) {
    return {
      stage,
      category: 'network',
      message: `Network error (${netCode}).`,
    };
  }

  return {
    stage,
    category: 'unexpected',
    message: 'Unexpected internal error during execution.',
  };
}
