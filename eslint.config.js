import { baseConfig } from '@k-b3r/agent-config/eslint'

export default [
  ...baseConfig({
    tsconfigRootDir: import.meta.dirname,
    // Composition roots: the only files that read process.env.
    entryPoints: ['src/workers/*/index.ts'],
    // The injectable delay; the only place allowed to sleep.
    delayModules: ['src/platform/delay.ts'],
    // Pure decision code (no clock, randomness, fetch, process). Uncomment once the
    // architecture fit check has modules; pure code defaults to a module's domain/ (list files instead if the repo lays it out differently, and record that in CODING_STANDARDS.md).
    // pureCorePaths: ['src/modules/*/domain/**'],
    // Modules start flat (no domain/ folder): list the pure files, see CODING_STANDARDS.md.
    pureCorePaths: [
      'src/modules/jobs/transitions.ts',
      'src/modules/jobs/retry-policy.ts',
      'src/modules/jobs/row-mapper.ts',
      'src/modules/jobs/move-rules.ts',
      'src/modules/jobs/outcome-moves.ts',
      'src/modules/claim/match-key.ts',
      'src/modules/claim/claim-text.ts',
      'src/modules/claim/holder.ts',
      'src/modules/runner/container-args.ts',
      'src/modules/runner/commit-message.ts',
      'src/modules/runner/push-rules.ts',
      'src/modules/intake/map-issue.ts',
      'src/modules/intake/match-team.ts',
      'src/modules/intake/settings.ts',
      'src/modules/intake/decide.ts',
      'scripts/code-shape.mjs',
    ],
    // Flat shape (fit check 1: one module, no module folders): list the pure files instead.
    // pureCorePaths: ['src/pricing.ts', 'src/parse.ts'],
  }),
  // VitePress output, generated.
  { ignores: ['docs/.vitepress/cache/**', 'docs/.vitepress/dist/**'] },
  // Repo-specific blocks (framework plugins, extra bans) go here.
]
