import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'chat-sdk-adapter',
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
