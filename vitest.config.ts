import { defineConfig } from 'vitest/config';

// Separate from vite.config.ts: the CRX plugin is only needed to build the extension.
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
  },
});
