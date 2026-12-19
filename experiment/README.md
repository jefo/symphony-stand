# Live Experiment Protocol

Протокол воспроизведения живого стенда: реальный GitHub-репозиторий, реальные `git worktree`, реальные сессии Codex App Server, реальный `npm test` и реальные Pull Request'ы.

## Файлы

| Файл | Назначение |
| --- | --- |
| `issues.mjs` | Issue pack: `#41`–`#44` и `RECOVERY_ISSUE` (в live-прогоне получил `#47` из-за общей нумерации GitHub issues/PR). |
| `setup-demo-repo.mjs` | Создаёт временный GitHub-репозиторий, пушит `demo-repo`, создаёт метки и (для нового репо) 40 закрытых placeholder-issues, затем `#41`–`#44`. |
| `run-live-experiment.mjs` | Phase A: полный прогон `#41`–`#44` с `--drain`. Phase B: создаёт recovery issue, запускает оркестратор, убивает его process group `SIGKILL` посреди агентской сессии, перезапускает и ждёт завершения. |
| `verify-live-run.mjs` | Проверяет 7 ворот по JSONL-трейсу и GitHub API, генерирует Markdown-отчёт. |
| `results/` | Снимок результатов реального прогона 2026-12-19. |

## Команды

```bash
cd experiment

node setup-demo-repo.mjs --repo=jefo/symphony-stand-demo --visibility=private

node run-live-experiment.mjs --repo=jefo/symphony-stand-demo --poll-ms=2500

node verify-live-run.mjs --repo=jefo/symphony-stand-demo
```

Артефакты по умолчанию пишутся в `4-my-videos/autonomous-dev-orchestrator/artifacts/`:

- `stand-live-trace.jsonl` — структурированный трейс оркестратора;
- `stand-live-recovery-event.json` — факт kill/recovery;
- `stand-live-recovery-run1.log` — stdout первого recovery-запуска;
- `stand-live-report.md` — отчёт по 7 воротам.

## Что проверяется

1. **G1 Параллельность** — `#41` и `#42` одновременно исполняются двумя реальными воркерами; в трейсе разные `sessionId` Codex App Server и пересекающиеся интервалы.
2. **G2 Изоляция** — ветки/PR `#41` и `#42` меняют только свои файлы, пересечений нет.
3. **G3 Лимит конкурентности** — `#44` остаётся в очереди, пока заняты оба слота (`CONCURRENCY_CAP_QUEUED`, `activeCount: 2`, `maxConcurrentAgents: 2`), и стартует только после освобождения слота.
4. **G4 Настоящий провал** — `#44` (намеренно невыполнимый контракт) дважды реально валит `npm test`; после `max_retries` получает `blocked` с сырым логом в комментарии. `#41` и `#42` проходят независимую host-side проверку.
5. **G5 Устойчивость** — повторные `tick()` во время работы не создают дублей воркеров; `SIGKILL` оркестратора посреди recovery-задачи оставляет issue в `ai-in-progress`; после рестарта `reconcileAfterRestart()` возвращает её в `ai-ready`, новая сессия доводит до одного PR.
6. **G6 Реальный результат** — открыты настоящие GitHub PR с summary, diff-stat и выводом `npm test`; `mergedAt = null`.
7. **G7 Контроль человека** — в публикаторе нет методов merge/deploy; `#43 Deploy to production` без `ai-ready` вообще не запускается; все завершённые задачи попадают в `human-review`, PR никто не сливает.

## Результат прогона 2026-12-19

См. [`results/live-report.md`](results/live-report.md). Все 7 ворот — **PASS**; 3 открытых PR, 1 честно `blocked`, 1 recovery после `SIGKILL`.

## Честные замечания

- Live-прогон `#41`/`#42` завершил исправление в первой же агентской сессии: Codex сам прогнал тесты, увидел красный и починил. Ветка «host validation failed → retry → pass» отдельно проверяется детерминированным тестом `orchestrator/tests/readiness-7-gates.test.ts`.
- `#44` — не баг реального репозитория, а намеренный негативный контроль: он проверяет, что оркестратор не рисует зелёную галочку там, где проверка не может пройти.
- Recovery-задача получила номер `#47`: GitHub нумерует issues и PR в одной последовательности, а PR `#45` и `#46` уже заняли номера к моменту её создания.
