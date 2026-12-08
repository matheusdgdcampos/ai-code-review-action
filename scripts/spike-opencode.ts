import { OpenCodeProvider } from '../src/ai/opencode-provider.js';
import { parseOpenCodeApiProtocol } from '../src/types.js';

async function main(): Promise<void> {
  const apiKey = process.env.OPENCODE_API_KEY?.trim();
  const model = process.env.OPENCODE_MODEL?.trim();
  const baseUrl = process.env.OPENCODE_BASE_URL?.trim() || undefined;
  const apiProtocol = parseOpenCodeApiProtocol(process.env.OPENCODE_API_PROTOCOL);

  if (!apiKey) {
    console.error('Error: OPENCODE_API_KEY environment variable is required.');
    process.exit(1);
  }
  if (!model) {
    console.error('Error: OPENCODE_MODEL environment variable is required (e.g., kimi-k2.5).');
    process.exit(1);
  }

  const sampleDiff = [
    'File: src/auth/role.ts (modified)',
    'L10:   export async function updateUserRole(userId: string, newRole: string) {',
    'L11: +   return db.users.update({ where: { id: userId }, data: { role: newRole } });',
    'L12:   }',
  ].join('\n');

  const systemPrompt = [
    'You are a senior code reviewer. Respond strictly with a single valid JSON object matching this exact schema:',
    '{',
    '  "summary": "string",',
    '  "newFindings": [',
    '    {',
    '      "severity": "critical | high | medium | low",',
    '      "category": "bugs | security | performance | architecture | code-quality | tests",',
    '      "file": "path/from/repo/root",',
    '      "line": 11,',
    '      "symbolOrAnchor": "functionOrBlockName",',
    '      "title": "short specific title",',
    '      "description": "concrete explanation of the problem",',
    '      "suggestion": "concise fix or null"',
    '    }',
    '  ],',
    '  "revalidations": []',
    '}',
  ].join('\n');

  const provider = new OpenCodeProvider({ apiKey, baseUrl, apiProtocol });
  const res = await provider.generateReview({
    systemPrompt,
    userPrompt: `Review this diff and return JSON:\n\n${sampleDiff}`,
    model,
    timeoutMs: 60_000,
  });

  console.log(`Protocol: ${apiProtocol} | Model: ${model}`);
  console.log('Usage:', JSON.stringify(res.usage ?? {}));
  console.log('Validated JSON payload:', JSON.stringify(res.parsed, null, 2));
}

main().catch((err: unknown) => {
  console.error('Spike failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
