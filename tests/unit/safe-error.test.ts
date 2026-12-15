import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AIAuthError,
  AIProviderError,
  AIRateLimitError,
  AIResponseFormatError,
} from '../../src/ai/provider.js';
import {
  formatSafeFailure,
  PipelineStageError,
  sanitizeLogText,
} from '../../src/logging/safe-error.js';

describe('safe-error', () => {
  it('sanitizes secrets, env var names, token prefixes, and URLs', () => {
    const raw =
      'Failed calling https://internal.proxy.local/v1 with OPENCODE_API_KEY, GITHUB_TOKEN, OPENAI_API_KEY, secrets.OPENCODE_API_KEY, Bearer my-bearer-tok, sk-1234567890abcdef, ghp_abcdef123456, github_pat_xyz123 and custom-secret-val.';
    const cleaned = sanitizeLogText(raw, ['custom-secret-val']);

    expect(cleaned).not.toContain('https://internal.proxy.local/v1');
    expect(cleaned).not.toContain('OPENCODE_API_KEY');
    expect(cleaned).not.toContain('GITHUB_TOKEN');
    expect(cleaned).not.toContain('OPENAI_API_KEY');
    expect(cleaned).not.toContain('secrets.OPENCODE_API_KEY');
    expect(cleaned).not.toContain('my-bearer-tok');
    expect(cleaned).not.toContain('sk-1234567890abcdef');
    expect(cleaned).not.toContain('ghp_abcdef123456');
    expect(cleaned).not.toContain('github_pat_xyz123');
    expect(cleaned).not.toContain('custom-secret-val');
  });

  it('formats AI domain errors strictly without leaking env var names or raw details', () => {
    const authErr = new PipelineStageError('ai-inference', new AIAuthError('secret detail', 401));
    expect(formatSafeFailure(authErr)).toEqual({
      stage: 'ai-inference',
      category: 'auth',
      message:
        'AI provider authentication failed (HTTP 401). Verify credentials and access permissions.',
    });

    const rateErr = new PipelineStageError('ai-inference', new AIRateLimitError('raw 429 body'));
    expect(formatSafeFailure(rateErr)).toEqual({
      stage: 'ai-inference',
      category: 'rate_limit',
      message: 'AI provider rate limit exceeded (HTTP 429). Retry later.',
    });

    const formatErr = new PipelineStageError(
      'ai-inference',
      new AIResponseFormatError('raw model text'),
    );
    expect(formatSafeFailure(formatErr)).toEqual({
      stage: 'ai-inference',
      category: 'ai_response_format',
      message: 'AI provider returned an invalid response format after retry.',
    });

    const timeoutErr = new PipelineStageError(
      'ai-inference',
      new AIProviderError('AI provider request timed out.'),
    );
    expect(formatSafeFailure(timeoutErr)).toEqual({
      stage: 'ai-inference',
      category: 'ai_provider',
      message: 'AI provider request timed out.',
    });

    const httpErr = new PipelineStageError('ai-inference', new AIProviderError('raw', 502));
    expect(formatSafeFailure(httpErr)).toEqual({
      stage: 'ai-inference',
      category: 'ai_provider',
      message: 'AI provider request failed (HTTP 502).',
    });
  });

  it('formats GitHub HTTP errors without leaking response payloads', () => {
    const err403 = new PipelineStageError('publish', { status: 403, message: 'sensitive payload' });
    expect(formatSafeFailure(err403)).toEqual({
      stage: 'publish',
      category: 'github_auth',
      message: 'GitHub API authorization failed (HTTP 403). Verify workflow token permissions.',
    });

    const err500 = new PipelineStageError('pr-metadata', {
      status: 500,
      message: 'internal trace',
    });
    expect(formatSafeFailure(err500)).toEqual({
      stage: 'pr-metadata',
      category: 'github_api',
      message: 'GitHub API request failed (HTTP 500).',
    });
  });

  it('formats config, network, and unexpected errors safely', () => {
    const zodResult = z.object({ language: z.enum(['pt-BR', 'en']) }).safeParse({ language: 'fr' });
    expect(zodResult.success).toBe(false);
    if (!zodResult.success) {
      const formatted = formatSafeFailure(new PipelineStageError('config', zodResult.error));
      expect(formatted.stage).toBe('config');
      expect(formatted.category).toBe('config');
    }

    const configErr = formatSafeFailure(
      new PipelineStageError(
        'config',
        new Error('Invalid config at https://secret.url using OPENCODE_API_KEY'),
      ),
    );
    expect(configErr.category).toBe('config');
    expect(configErr.message).not.toContain('OPENCODE_API_KEY');
    expect(configErr.message).not.toContain('https://secret.url');

    const netErr = formatSafeFailure(
      new PipelineStageError(
        'ai-inference',
        Object.assign(new Error('connect ETIMEDOUT 10.0.0.1'), { code: 'ETIMEDOUT' }),
      ),
    );
    expect(netErr).toEqual({
      stage: 'ai-inference',
      category: 'network',
      message: 'Network error (ETIMEDOUT).',
    });

    const unexpected = formatSafeFailure(
      new PipelineStageError('reconcile', new Error('Internal crash with secret_val')),
    );
    expect(unexpected).toEqual({
      stage: 'reconcile',
      category: 'unexpected',
      message: 'Unexpected internal error during execution.',
    });
  });
});
