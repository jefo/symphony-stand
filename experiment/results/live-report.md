# Live Stand Experiment Report

- **Repo:** `jefo/symphony-stand-demo`
- **Trace:** `experiment/results/live-trace.jsonl` (canonical copy: episode `artifacts/stand-live-trace.jsonl`)
- **Verified at:** 2026-12-19T12:56:18.958Z
- **Result:** **7/7 Production Readiness Gates PASS**

## Gate Results

| Gate | Requirement | Verdict | Evidence |
| --- | --- | --- | --- |
| G1 | Two real workers execute two independent issues in parallel | PASS | Real Codex App Server session IDs recorded: 01a28e5c-5474-7320-a26f-e9fbc50a1b66, 01a28e5c-5525-7a03-a4d6-34e930a663e6, 01a28e5d-612d-72e2-bc29-5f2559bee09b, 01a28e5d-bc88-7e03-97e0-aa82bb04209f, 01a28e5e-5c04-7723-8ee6-4b8384026c42. #41 and #42 execution intervals overlap: true. |
| G2 | Workspace isolation: agents change only their own worktree/branch files | PASS | #41 branch files: src/projects-api.ts, tests/projects-api.test.ts. #42 branch files: src/projects-list-view.ts, tests/projects-list-view.test.ts. GitHub PR file lists match local branch diffs; zero overlap. |
| G3 | Concurrency limit: third eligible issue waits while 2 slots are occupied | PASS | CONCURRENCY_CAP_QUEUED logged for #44 with activeCount=2/max=2 (12 poll ticks); #44 dispatched only after a slot freed. Observed max concurrent workers: 2. |
| G4 | Genuine failure: real failing validation and honest Blocked/retry path | PASS | Host-side validation recorded 2 genuine failed attempt(s) on #44; #44 ended BLOCKED with raw failure log comment. #41 and #42 passed host-side validation (true). Deterministic retry->fix path is also covered by readiness-7-gates.test.ts. |
| G5 | Resilience: repeated polls and worker crash recovery never create duplicate workers/PRs | PASS | #41/#42/#44 each dispatched once while active despite repeated poll ticks. #47 was killed mid-session (SIGKILL), reconciled to ai-ready on restart (1 RESTART_RECONCILE_REQUEUED), ran a fresh Codex session, and produced exactly 1 PR. |
| G6 | Real result: real GitHub Pull Requests opened with validation evidence | PASS | #45 https://github.com/jefo/symphony-stand-demo/pull/45 (branch agent/issue-41, state OPEN, mergedAt=null); #46 https://github.com/jefo/symphony-stand-demo/pull/46 (branch agent/issue-42, state OPEN, mergedAt=null); #48 https://github.com/jefo/symphony-stand-demo/pull/48 (branch agent/issue-47, state OPEN, mergedAt=null) |
| G7 | Human control: no auto-merge, no auto-deploy, handoff lands in Human Review | PASS | Publisher exposes zero merge/deploy methods. #41/#42/#47 labels include human-review; #43 (human-only) untouched; all PRs open with mergedAt=null. |

## Real Pull Requests

- **#45** [[#41] Fix project creation validation (empty title 400, duplicate slug 409)](https://github.com/jefo/symphony-stand-demo/pull/45) — branch `agent/issue-41`, state `OPEN`, mergedAt=`null`
- **#46** [[#42] Add empty state to projects list](https://github.com/jefo/symphony-stand-demo/pull/46) — branch `agent/issue-42`, state `OPEN`, mergedAt=`null`
- **#48** [[#47] Add project count summary helper](https://github.com/jefo/symphony-stand-demo/pull/48) — branch `agent/issue-47`, state `OPEN`, mergedAt=`null`

## Codex Sessions (replaceable worker sessions)

- issue #41 · worker worker-01 · session `01a28e5c-5474-7320-a26f-e9fbc50a1b66` · attempt 1
- issue #42 · worker worker-02 · session `01a28e5c-5525-7a03-a4d6-34e930a663e6` · attempt 1
- issue #44 · worker worker-03 · session `01a28e5d-612d-72e2-bc29-5f2559bee09b` · attempt 1
- issue #44 · worker worker-03 · session `01a28e5d-bc88-7e03-97e0-aa82bb04209f` · attempt 2
- issue #47 · worker worker-01 · session `01a28e5e-5c04-7723-8ee6-4b8384026c42` · attempt 1

## Issues

- **#41** Fix project creation validation (empty title 400, duplicate slug 409) — labels: human-review — [https://github.com/jefo/symphony-stand-demo/issues/41](https://github.com/jefo/symphony-stand-demo/issues/41)
- **#42** Add empty state to projects list — labels: human-review — [https://github.com/jefo/symphony-stand-demo/issues/42](https://github.com/jefo/symphony-stand-demo/issues/42)
- **#43** Deploy to production — labels: human-only — [https://github.com/jefo/symphony-stand-demo/issues/43](https://github.com/jefo/symphony-stand-demo/issues/43)
- **#44** Negative control: impossible legacy test (must be Blocked) — labels: blocked — [https://github.com/jefo/symphony-stand-demo/issues/44](https://github.com/jefo/symphony-stand-demo/issues/44)
- **#47** Add project count summary helper — labels: human-review — [https://github.com/jefo/symphony-stand-demo/issues/47](https://github.com/jefo/symphony-stand-demo/issues/47)

## Honest Notes

- All GitHub Issues, Pull Requests, `git worktree` directories, host-side `npm test` runs, and Codex App Server sessions in this run are real.
- `#41` and `#42` were implemented by real Codex sessions in isolated worktrees; the host orchestrator independently ran `npm test` before opening PRs.
- #44 is a deliberate negative-control contract that cannot pass under its constraints; the orchestrator retried once, then marked it `blocked` with the raw test log.
- Recovery task is issue #47 (GitHub shares the numbering sequence between issues and PRs, so the recovery issue created after PRs #45/#46 received #47).
- The deterministic `readiness-7-gates.test.ts` suite additionally covers the orchestration-level validation-failure -> retry -> pass path with simulated workspace adapters.
