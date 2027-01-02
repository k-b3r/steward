import { baseConfig } from '@k-b3r/agent-config/eslint'
import pkg from './package.json' with { type: 'json' }

export default [
  ...baseConfig({
    tsconfigRootDir: import.meta.dirname,
    // Composition roots: the only files that read process.env.
    entryPoints: ['src/workers/*/index.ts'],
    // The injectable delay; the only place allowed to sleep.
    delayModules: ['src/platform/delay.ts'],
    // Pure decision code (no clock, randomness, fetch, process): the list lives once in
    // package.json agentConfig.mutationPaths, see CODING_STANDARDS.md.
    pureCorePaths: pkg.agentConfig.mutationPaths,
  }),
  // VitePress output, generated.
  { ignores: ['docs/.vitepress/cache/**', 'docs/.vitepress/dist/**'] },
  // Repo-specific blocks (framework plugins, extra bans) go here.
]
