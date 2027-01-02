import pkg from './package.json' with { type: 'json' }

export default {
  $schema: './node_modules/@stryker-mutator/core/schema/stryker-schema.json',
  testRunner: 'vitest',
  vitest: {
    configFile: 'vitest.config.ts',
  },
  plugins: ['@stryker-mutator/vitest-runner'],
  mutate: [...pkg.agentConfig.mutationPaths, '!src/**/*.test.ts'],
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'json'],
  jsonReporter: {
    fileName: 'reports/mutation.json',
  },
  tempDirName: '.stryker-tmp',
}
