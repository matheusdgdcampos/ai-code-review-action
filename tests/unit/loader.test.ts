import { describe, expect, it, vi } from 'vitest';
import { loadConfigAndProfile } from '../../src/config/loader.js';
import type { ActionInputs } from '../../src/types.js';

const baseInputs: ActionInputs = {
  githubToken: 'tok',
  model: 'opencode-go/kimi-k2.5',
  reviewConfig: '.code-review/config.json',
};

describe('config loader', () => {
  it('merges workflow inputs > repo config (at baseSha) > defaults', async () => {
    const getFileContentAtRef = vi.fn().mockImplementation(async (path: string, ref: string) => {
      expect(ref).toBe('base-sha-1');
      if (path === '.code-review/config.json') {
        return JSON.stringify({
          language: 'es',
          review: { profile: 'security', failOn: 'high', maxFindings: 10 },
        });
      }
      return null;
    });

    const loaded = await loadConfigAndProfile(
      { ...baseInputs, language: 'en', maxFindings: '5' },
      { getFileContentAtRef },
      'base-sha-1',
    );

    expect(loaded.config.language).toBe('en');
    expect(loaded.config.review.profile).toBe('security');
    expect(loaded.config.review.failOn).toBe('high');
    expect(loaded.config.review.maxFindings).toBe(5);
    expect(loaded.profileContent).toContain('Security Code Review Profile');
  });

  it('loads custom profile from baseSha when available', async () => {
    const getFileContentAtRef = vi.fn().mockImplementation(async (path: string) => {
      if (path === '.code-review/profiles/team.md') {
        return '# Team Custom Profile';
      }
      return null;
    });

    const loaded = await loadConfigAndProfile(
      { ...baseInputs, reviewProfile: 'team' },
      { getFileContentAtRef },
      'base-sha-1',
    );

    expect(loaded.profileContent).toBe('# Team Custom Profile');
  });

  it('rejects invalid language and missing profile clearly', async () => {
    const getFileContentAtRef = vi.fn().mockResolvedValue(null);

    await expect(
      loadConfigAndProfile(
        { ...baseInputs, language: 'fr' },
        { getFileContentAtRef },
        'base-sha-1',
      ),
    ).rejects.toThrow();

    await expect(
      loadConfigAndProfile(
        { ...baseInputs, reviewProfile: 'nonexistent' },
        { getFileContentAtRef },
        'base-sha-1',
      ),
    ).rejects.toThrow(/nonexistent/);
  });

  it('returns enabled=false when disabled in repo config', async () => {
    const getFileContentAtRef = vi.fn().mockImplementation(async (path: string) => {
      if (path === '.code-review/config.json') {
        return JSON.stringify({ enabled: false });
      }
      return null;
    });

    const loaded = await loadConfigAndProfile(baseInputs, { getFileContentAtRef }, 'base-sha-1');
    expect(loaded.config.enabled).toBe(false);
  });

  it('validates opencode-api-protocol and defaults to openai', async () => {
    const getFileContentAtRef = vi.fn().mockResolvedValue(null);

    const defaultLoaded = await loadConfigAndProfile(
      baseInputs,
      { getFileContentAtRef },
      'base-sha-1',
    );
    expect(defaultLoaded.config.opencodeApiProtocol).toBe('openai');

    const anthropicLoaded = await loadConfigAndProfile(
      { ...baseInputs, opencodeApiProtocol: 'anthropic' },
      { getFileContentAtRef },
      'base-sha-1',
    );
    expect(anthropicLoaded.config.opencodeApiProtocol).toBe('anthropic');

    const googleLoaded = await loadConfigAndProfile(
      { ...baseInputs, opencodeApiProtocol: 'google' },
      { getFileContentAtRef },
      'base-sha-1',
    );
    expect(googleLoaded.config.opencodeApiProtocol).toBe('google');

    await expect(
      loadConfigAndProfile(
        { ...baseInputs, opencodeApiProtocol: 'invalid' },
        { getFileContentAtRef },
        'base-sha-1',
      ),
    ).rejects.toThrow(/Invalid opencode-api-protocol/);
  });

  it('validates optional limits.minFiles and enforces minFiles <= maxFiles', async () => {
    const mockConfig = (limits: Record<string, unknown>) =>
      vi.fn().mockImplementation(async (path: string) => {
        if (path === '.code-review/config.json') {
          return JSON.stringify({ limits });
        }
        return null;
      });

    const omitted = await loadConfigAndProfile(
      baseInputs,
      { getFileContentAtRef: mockConfig({}) },
      'base-sha-1',
    );
    expect(omitted.config.limits.minFiles).toBeUndefined();

    const valid = await loadConfigAndProfile(
      baseInputs,
      { getFileContentAtRef: mockConfig({ minFiles: 5, maxFiles: 10 }) },
      'base-sha-1',
    );
    expect(valid.config.limits.minFiles).toBe(5);

    const equal = await loadConfigAndProfile(
      baseInputs,
      { getFileContentAtRef: mockConfig({ minFiles: 10, maxFiles: 10 }) },
      'base-sha-1',
    );
    expect(equal.config.limits.minFiles).toBe(10);

    for (const badLimits of [
      { minFiles: 0 },
      { minFiles: -1 },
      { minFiles: 1.5 },
      { minFiles: 201 },
      { minFiles: 11, maxFiles: 10 },
      { minFiles: 50 }, // exceeds default maxFiles (40)
    ]) {
      await expect(
        loadConfigAndProfile(
          baseInputs,
          { getFileContentAtRef: mockConfig(badLimits) },
          'base-sha-1',
        ),
      ).rejects.toThrow(/Invalid schema/);
    }
  });
});
