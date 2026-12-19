# Symphony Stand — компактный оркестратор для AI-агентов

Учебный стенд к выпуску **«Почему AI-кодерам не нужен AI-менеджер — OpenAI Symphony»**.

Главный тезис: **задача — долговечная сущность, сессия агента — сменный исполнитель**. Координацию держит обычная детерминированная программа, а не ещё один LLM-менеджер.

## Что лежит в репозитории

| Путь | Что это |
| --- | --- |
| [`orchestrator/`](orchestrator/) | TypeScript-оркестратор по мотивам OpenAI Symphony: GitHub Issues → `git worktree` → Codex App Server → host-side `npm test` → Pull Request. |
| [`demo-repo/`](demo-repo/) | Небольшой учебный проект с `WORKFLOW.md`, `ProjectsStore`, списком проектов и тестами. |
| [`experiment/`](experiment/) | Issue pack, скрипты настройки/запуска/проверки живого эксперимента и снимок результатов. |

Исходники оркестратора намеренно небольшие: один долгоживущий процесс, два параллельных воркера, никакой базы данных, брокера сообщений, dashboard и иерархии субагентов.

## Живой эксперимент: 7/7 ворот пройдены

Эксперимент выполнен **19 декабря 2026** на реальном временном GitHub-репозитории и реальных сессиях Codex App Server. Все PR открыты, ничего не слито.

| Задача | Что произошло | Результат |
| --- | --- | --- |
| **#41** Валидация API | Реальная Codex-сессия в своём `git worktree` добавила регрессионные тесты и исправила `projects-api.ts` | Host-side `npm test` зелёный → [PR #45](https://github.com/jefo/symphony-stand-demo/pull/45), метка `human-review` |
| **#42** Пустой список | Вторая Codex-сессия параллельно в отдельном worktree добавила empty state и тест | Host-side `npm test` зелёный → [PR #46](https://github.com/jefo/symphony-stand-demo/pull/46), метка `human-review` |
| **#43** Деплой в прод | Без метки `ai-ready` — intake-фильтр не допустил задачу | Не запускалась, не слита, не задеплоена |
| **#44** Негативный контроль | Намеренно невыполнимый контракт; две реальные попытки провалили `npm test` | `blocked`, сырой лог теста приложен комментарием к issue |
| **#47** Восстановление | Оркестратор убит `SIGKILL` посреди сессии; после рестарта задача сверена с трекером, возвращена в очередь и выполнена новой сессией | [PR #48](https://github.com/jefo/symphony-stand-demo/pull/48), без дублей воркеров и PR |

> Номер recovery-задачи — `#47`, потому что GitHub использует общую нумерацию для issues и PR: номера `#45` и `#46` заняли первые два Pull Request.

Полный отчёт с доказательствами и ID сессий: [`experiment/results/live-report.md`](experiment/results/live-report.md) и `4-my-videos/autonomous-dev-orchestrator/artifacts/stand-live-report.md`. Сырой JSONL-трейс: `artifacts/stand-live-trace.jsonl`.

## Архитектура

```
GitHub Issues (ai-ready)
        │
        ▼
GitHubIssuesAdapter ──► Scheduler.tick()
                          │  лимит: max_concurrent_agents = 2
                          │  идемпотентность: 1 активный воркер на issue
                          ▼
                 WorktreeManager  ──►  ../.agent-workspaces/issue-N
                          │                branch agent/issue-N
                          ▼
                 CodexAppServerClient (JSON-RPC over stdio)
                          │  thread/start + turn/start, sandbox workspace-write
                          ▼
               host-side Validation: npm test в worktree
                          │
              ┌───────────┴───────────┐
           PASS                        FAIL
              │                          │
   GitHubPullRequestPublisher     retry с сырым выводом → Blocked
   (PR + evidence, merge OFF)     (после max_retries)
```

| Механизм | Где | Что гарантирует |
| --- | --- | --- |
| Work control plane | `tracker/GitHubIssuesAdapter.ts` | Работа живёт в issue, а не в открытом окне терминала; исполняются только `ai-ready`. |
| Workflow contract | `demo-repo/WORKFLOW.md`, `workflow/WorkflowLoader.ts` | Правила, команды проверки и границы запретов лежат в репозитории рядом с кодом. |
| Scheduler | `scheduler/Scheduler.ts`, `RuntimeState.ts` | Лимит конкурентности 2, идемпотентный диспатч, bounded retry, reconcile после рестарта. |
| Workspace isolation | `workspace/WorktreeManager.ts` | У каждой задачи свой `git worktree` и своя ветка. |
| Agent runtime | `agent/CodexAppServerClient.ts`, `AgentRunner.ts` | Программный запуск заменяемой сессии Codex App Server, сбор событий, таймаут, изолированный HOME. |
| Evidence & handoff | `handoff/Validation.ts`, `handoff/PullRequestPublisher.ts` | Оркестратор сам прогоняет тесты и только потом открывает PR; merge/deploy методов нет. |

Подробности по модулям и CLI — в [`orchestrator/README.md`](orchestrator/README.md).

## Быстрый старт

Требования: Node.js >= 22.18 (нативный запуск `.ts`), `git`, `codex` CLI с настроенным провайдером модели, `gh` CLI с правом `repo` и доступом к git по SSH/HTTPS.

```bash
# Детерминированные тесты оркестратора (без сети и без вызовов LLM)
cd orchestrator
node --test tests/*.test.ts

# Проверка типов (если установлены devDependencies: npm install)
npm run typecheck
```

Воспроизвести живой эксперимент на своём временном GitHub-репозитории:

```bash
cd experiment

# 1. Создать временный репозиторий, запушить demo-repo, создать метки и issues #41–#44
node setup-demo-repo.mjs --repo=<owner>/symphony-stand-demo --visibility=private

# 2. Запустить Phase A (параллельные #41/#42, очередь #44, Blocked) и Phase B (kill + recovery)
node run-live-experiment.mjs --repo=<owner>/symphony-stand-demo --poll-ms=2500

# 3. Проверить 7 ворот по трейсу и GitHub API, собрать отчёт
node verify-live-run.mjs --repo=<owner>/symphony-stand-demo
```

Для запуска вручную:

```bash
node orchestrator/src/main.ts \
  --repo=<owner>/repo \
  --repo-root=<путь-к-клону-demo-repo> \
  --drain --poll-ms=2500 \
  --log=<путь-к-jsonl-трейсу>
```

## Границы безопасности и честные ограничения

- **`git worktree` — не песочница безопасности.** Он изолирует рабочие директории и ветки, но worktree делят общий `.git` и файловую систему хоста. Для недоверенного кода нужны контейнеры/VM.
- **GitHub-токены не попадают агенту:** дочернее окружение Codex очищается от `GH_TOKEN`, `GITHUB_TOKEN`, `GH_CONFIG_DIR`, `SSH_AUTH_SOCK` и др.; Codex App Server запускается с отдельным временным `HOME`, где есть только минимальный конфиг Codex. `gh` и `git push` выполняются только на стороне оркестратора.
- **Агент не может сам смержить или задеплоить:** в `GitHubPullRequestPublisher` физически нет методов merge/deploy; PR остаётся открытым до решения человека.
- **Нет LLM-менеджера, dashboard, Redis/PostgreSQL, auto-merge и auto-deploy.** Это сознательно исключено из стенда.
- **Агент не обязан быть всесильным:** стенд требует agent-ready репозитория — воспроизводимых тестов, явного контракта и критериев приёмки. Размытые архитектурные задачи остаются инженеру.
- **Детерминированный тест ≠ живой прогон.** `tests/readiness-7-gates.test.ts` проверяет логику планировщика на simulated adapters; `experiment/results/live-report.md` фиксирует реальный прогон с GitHub и Codex.

## Отношение к OpenAI Symphony

Это самостоятельная учебная TypeScript-реализация по мотивам открытой спецификации OpenAI Symphony, а не официальный порт:

- [An open-source spec for Codex orchestration: Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/)
- [openai/symphony — SPEC.md](https://github.com/openai/symphony/blob/main/SPEC.md)

Официальный проект — инженерный preview для доверенных сред; здесь воспроизведён минимальный вертикальный срез его идей: durable issue, `WORKFLOW.md`, per-issue workspace, bounded concurrency, recovery и evidence-based handoff.
