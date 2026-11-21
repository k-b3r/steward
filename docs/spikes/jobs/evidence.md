# Spike evidence: jobs

Generated from git. Each `[ ]` item needs an entry in the write-up: what changed and why.

## Stub changes (data structures, interfaces)

```diff
diff --git a/package.json b/package.json
index 70ada9b..3f30082 100644
--- a/package.json
+++ b/package.json
@@ -38,13 +38,16 @@
     "@stryker-mutator/core": "^10.0.0",
     "@stryker-mutator/vitest-runner": "^10.0.0",
     "@types/node": "^22.0.0",
+    "@types/pg": "^8.23.1",
     "dependency-cruiser": "^18.5.0",
+    "drizzle-kit": "^0.31.11",
     "eslint": "^10.11.0",
     "eslint-config-prettier": "^10.1.8",
     "globals": "^17.13.0",
     "knip": "^6.39.0",
     "lefthook": "^2.1.16",
     "prettier": "^3.9.9",
+    "tsx": "^4.23.15",
     "typescript": "^5.6.0",
     "typescript-eslint": "^8.71.0",
     "vitest": "^2.1.0"
@@ -57,5 +60,9 @@
   },
   "engines": {
     "node": ">=22"
+  },
+  "dependencies": {
+    "drizzle-orm": "^0.45.4",
+    "pg": "^8.23.1"
   }
 }
diff --git a/src/modules/jobs/retry-policy.ts b/src/modules/jobs/retry-policy.ts
index 8bb63d4..a4fa84c 100644
--- a/src/modules/jobs/retry-policy.ts
+++ b/src/modules/jobs/retry-policy.ts
@@ -13,6 +13,8 @@ import type { FailureKind, Job, RetryDecision } from './types.js'
  *
  * Constants: BASE_DELAY_MS = 30_000, MAX_DELAY_MS = 900_000 (15 minutes).
  */
-export function decideRetry(_job: Job, _kind: FailureKind, _now: Date): RetryDecision {
-  throw new Error('not implemented')
+export function decideRetry(job: Job, kind: FailureKind, now: Date): RetryDecision {
+  if (kind !== 'infra' || job.attempt + 1 >= job.maxAttempts) return { action: 'fail' }
+  const delay = Math.min(30_000 * 2 ** job.attempt, 900_000)
+  return { action: 'retry', nextRunAt: new Date(now.getTime() + delay) }
 }
diff --git a/src/modules/jobs/transitions.ts b/src/modules/jobs/transitions.ts
index 9a69fe5..3c3d685 100644
--- a/src/modules/jobs/transitions.ts
+++ b/src/modules/jobs/transitions.ts
@@ -12,6 +12,13 @@ import type { JobState } from './types.js'
  *
  * A move to the same state is never legal.
  */
-export function canTransition(_from: JobState, _to: JobState): boolean {
-  throw new Error('not implemented')
+const LEGAL: Record<JobState, JobState[]> = {
+  queued: ['running', 'cancelled'],
+  running: ['done', 'queued', 'failed', 'cancelled'],
+  failed: ['queued'],
+  cancelled: ['queued'],
+  done: [],
+}
+export function canTransition(from: JobState, to: JobState): boolean {
+  return LEGAL[from].includes(to)
 }
```

## Files touched but not in TODO.md

- [ ] `drizzle.config.ts`
- [ ] `pnpm-lock.yaml`
- [ ] `spike.ts`

## TODO.md entries the spike never touched

- [ ] `src/platform/db.ts`
- [ ] `eslint.config.js`

## Hacks and escape hatches added

- [ ] `src/modules/jobs/schema.ts:27` SPIKE-HACK: `failure: jsonb('failure'), // SPIKE-HACK: jsonb instead of failure_kind + reason columns, faster to write`
- [ ] `src/modules/jobs/store.ts:10` SPIKE-HACK: `// SPIKE-HACK: no row mapper module, inline mapping, casts state to JobState without validating`
- [ ] `src/modules/jobs/store.ts:51` SPIKE-HACK: `// SPIKE-HACK: retry decision lives inside moveJob; real build wants the caller to decide and pass the target state`
