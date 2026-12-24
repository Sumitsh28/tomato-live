import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // Integration tests share one database: run files one at a time (tests inside still race on purpose).
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
      REDIS_PREFIX: 'tltest',
      RUN_BACKGROUND_LOOPS: 'false',
      RATE_LIMIT_PROFILE: 'off',
      ENABLE_EVAL_HOOKS: 'true',
      LOG_LEVEL: 'silent',
      OPENAI_API_KEY: '',
    },
  },
});
