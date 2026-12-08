import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

function markdownTextPlugin() {
  return {
    name: 'markdown-text-loader',
    transform(_code: string, id: string) {
      if (id.endsWith('.md')) {
        const content = readFileSync(id, 'utf8');
        return {
          code: `export default ${JSON.stringify(content)};`,
          map: null,
        };
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [markdownTextPlugin()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
