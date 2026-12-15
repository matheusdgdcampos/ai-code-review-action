import { describe, expect, it, vi } from 'vitest';
import {
  normalizeModelId,
  OpenCodeProvider,
  resolveProtocolBaseUrl,
} from '../../src/ai/opencode-provider.js';
import {
  AIAuthError,
  AIProviderError,
  AIRateLimitError,
  AIResponseFormatError,
} from '../../src/ai/provider.js';

function mockOpenAIResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1700000000,
      model: 'kimi-k2.5',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function mockAnthropicResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'minimax-m2.5',
      content: [{ type: 'text', text: content }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 12, output_tokens: 24 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function mockGoogleResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        { content: { role: 'model', parts: [{ text: content }] }, finishReason: 'STOP' },
      ],
      usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 25, totalTokenCount: 40 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

const samplePayload = {
  summary: 'Encontrado um problema de permissão.',
  newFindings: [
    {
      severity: 'high',
      category: 'security',
      file: 'src/auth/service.ts',
      line: 15,
      symbolOrAnchor: 'updateUserRole',
      title: 'Falta verificação de permissão',
      description: 'Qualquer usuário autenticado pode alterar cargos.',
      suggestion: 'Validar role admin antes de atualizar.',
    },
  ],
  revalidations: [],
};

const okPayload = { summary: 'Sem problemas.', newFindings: [], revalidations: [] };

describe('OpenCodeProvider', () => {
  it('uses OpenAI default protocol URL, Bearer header, opencode-go/ normalization, fenced JSON, and usage', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        mockOpenAIResponse(`\`\`\`json\n${JSON.stringify(samplePayload)}\n\`\`\``),
      );

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret-test-123',
      fetch: fetchMock,
    });
    const res = await provider.generateReview({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'opencode-go/kimi-k2.5',
      timeoutMs: 5000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer sk-secret-test-123');
    expect(headers.get('x-opencode-session')).toMatch(/^ses_/);
    const body = JSON.parse(String(init?.body)) as { model: string };
    expect(body.model).toBe('kimi-k2.5');
    expect(res.parsed.newFindings).toHaveLength(1);
    expect(res.usage).toEqual({ promptTokens: 10, completionTokens: 20, totalTokens: 30 });
  });

  it('uses Anthropic protocol URL and x-api-key header', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(mockAnthropicResponse(JSON.stringify(okPayload)));

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret-test-123',
      apiProtocol: 'anthropic',
      fetch: fetchMock,
    });
    const res = await provider.generateReview({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'minimax-m2.5',
      timeoutMs: 5000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://opencode.ai/inference/go/anthropic/v1/messages');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-api-key')).toBe('sk-secret-test-123');
    expect(headers.get('x-opencode-session')).toMatch(/^ses_/);
    expect(res.parsed.summary).toBe('Sem problemas.');
  });

  it('uses Google protocol URL and x-goog-api-key header', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(mockGoogleResponse(JSON.stringify(okPayload)));

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret-test-123',
      apiProtocol: 'google',
      fetch: fetchMock,
    });
    const res = await provider.generateReview({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'gemini-2.5-flash',
      timeoutMs: 5000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://opencode.ai/inference/go/google/v1beta/models/gemini-2.5-flash:generateContent',
    );
    const headers = new Headers(init?.headers);
    expect(headers.get('x-goog-api-key')).toBe('sk-secret-test-123');
    expect(headers.get('x-opencode-session')).toMatch(/^ses_/);
    expect(res.parsed.summary).toBe('Sem problemas.');
  });

  it('resolves protocol base URLs according to subpath rules', () => {
    expect(resolveProtocolBaseUrl(undefined, 'openai')).toBe(
      'https://opencode.ai/inference/go/openai/v1',
    );
    expect(resolveProtocolBaseUrl('https://proxy.example.com/', 'anthropic')).toBe(
      'https://proxy.example.com/anthropic/v1',
    );
    expect(resolveProtocolBaseUrl('https://proxy.example.com/openai/v1/', 'openai')).toBe(
      'https://proxy.example.com/openai/v1',
    );
  });

  it('validates and normalizes model IDs', () => {
    expect(normalizeModelId('opencode-go/kimi-k2.5')).toBe('kimi-k2.5');
    expect(normalizeModelId('kimi-k2.5')).toBe('kimi-k2.5');
    expect(() => normalizeModelId('')).toThrowError(AIProviderError);
    expect(() => normalizeModelId('opencode-go/')).toThrowError(AIProviderError);
  });

  it('retries transient 429 with Retry-After and succeeds', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }),
      )
      .mockResolvedValueOnce(mockOpenAIResponse(JSON.stringify(okPayload)));

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret-test-123',
      fetch: fetchMock,
    });
    const res = await provider.generateReview({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'kimi-k2.5',
      timeoutMs: 5000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const session1 = new Headers(fetchMock.mock.calls[0]![1]?.headers).get('x-opencode-session');
    const session2 = new Headers(fetchMock.mock.calls[1]![1]?.headers).get('x-opencode-session');
    expect(session1).toMatch(/^ses_/);
    expect(session2).toBe(session1);
    expect(res.parsed.summary).toBe('Sem problemas.');
  });

  it('preserves caller-supplied x-opencode-session header without overwriting', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(mockOpenAIResponse(JSON.stringify(okPayload)));

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret',
      headers: { 'x-opencode-session': 'custom-session-1' },
      fetch: fetchMock,
    });
    await provider.generateReview({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'kimi-k2.5',
      timeoutMs: 5000,
    });

    const headers = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect(headers.get('x-opencode-session')).toBe('custom-session-1');
  });

  it('throws AIRateLimitError when 429 retries are exhausted without leaking secret', async () => {
    const secret = 'sk-super-secret-429';
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(`rate limited ${secret}`, { status: 429, headers: { 'Retry-After': '0' } }),
        ),
      );

    const provider = new OpenCodeProvider({
      apiKey: secret,
      maxRetries: 1,
      fetch: fetchMock,
    });

    try {
      await provider.generateReview({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        model: 'kimi-k2.5',
        timeoutMs: 5000,
      });
      expect.unreachable('Expected AIRateLimitError');
    } catch (err) {
      expect(err).toBeInstanceOf(AIRateLimitError);
      expect((err as Error).message).not.toContain(secret);
      expect((err as Error).message).not.toContain('rate limited');
      expect((err as Error).message).not.toContain('OPENCODE_API_KEY');
    }
  });

  it('fails fast on 401 with AIAuthError without retrying or leaking secret', async () => {
    const secret = 'sk-super-secret-xyz';
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(`Invalid key ${secret}`, { status: 401 }));

    const provider = new OpenCodeProvider({
      apiKey: secret,
      fetch: fetchMock,
    });

    try {
      await provider.generateReview({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        model: 'kimi-k2.5',
        timeoutMs: 5000,
      });
      expect.unreachable('Expected AIAuthError');
    } catch (err) {
      expect(err).toBeInstanceOf(AIAuthError);
      expect((err as Error).message).not.toContain(secret);
      expect((err as Error).message).not.toContain('Invalid key');
      expect((err as Error).message).not.toContain('OPENCODE_API_KEY');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('performs 1 corrective retry on invalid JSON and succeeds', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(mockOpenAIResponse('not valid json'))
      .mockResolvedValueOnce(mockOpenAIResponse(JSON.stringify(okPayload)));

    const logger = { info: vi.fn(), warning: vi.fn() };
    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret',
      fetch: fetchMock,
      logger,
    });
    const res = await provider.generateReview({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'kimi-k2.5',
      timeoutMs: 5000,
    });

    expect(logger.warning).toHaveBeenCalledTimes(1);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const session1 = new Headers(fetchMock.mock.calls[0]![1]?.headers).get('x-opencode-session');
    const session2 = new Headers(fetchMock.mock.calls[1]![1]?.headers).get('x-opencode-session');
    expect(session1).toMatch(/^ses_/);
    expect(session2).toBe(session1);
    expect(res.parsed.summary).toBe('Sem problemas.');
  });

  it('preserves caller-supplied x-opencode-session header without overwriting', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(mockOpenAIResponse(JSON.stringify(okPayload)));

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret',
      headers: { 'x-opencode-session': 'custom-session-1' },
      fetch: fetchMock,
    });
    await provider.generateReview({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'kimi-k2.5',
      timeoutMs: 5000,
    });

    const headers = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect(headers.get('x-opencode-session')).toBe('custom-session-1');
  });

  it('throws AIResponseFormatError if corrective retry also returns invalid JSON', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() => Promise.resolve(mockOpenAIResponse('{bad')));

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret',
      fetch: fetchMock,
    });

    await expect(
      provider.generateReview({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        model: 'kimi-k2.5',
        timeoutMs: 5000,
      }),
    ).rejects.toThrowError(AIResponseFormatError);
  });

  it('maps AbortError timeout to AIProviderError', async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(
        Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
      );

    const provider = new OpenCodeProvider({
      apiKey: 'sk-secret',
      maxRetries: 0,
      fetch: fetchMock,
    });

    await expect(
      provider.generateReview({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        model: 'kimi-k2.5',
        timeoutMs: 5000,
      }),
    ).rejects.toThrowError(AIProviderError);
  });

  it('throws AIAuthError without exposing env var name when apiKey is empty', () => {
    expect(() => new OpenCodeProvider({ apiKey: '   ' })).toThrowError(AIAuthError);
    try {
      new OpenCodeProvider({ apiKey: '' });
    } catch (err) {
      expect((err as Error).message).not.toContain('OPENCODE_API_KEY');
    }
  });
});
