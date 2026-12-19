# TypeScript Orchestrator (Symphony Stand)

Минимальный детерминированный оркестратор: GitHub Issues → изолированные `git worktree` → Codex App Server → host-side проверка → Pull Request на Human Review. Никакого LLM-менеджера, БД и брокера сообщений.

## Модули

| Модуль | Роль |
| --- | --- |
| `src/main.ts` | CLI: `--repo`, `--repo-root`, `--log`, `--poll-ms`, `--once` / `--drain`. При старте выполняет `reconcileAfterRestart()`. |
| `src/types.ts` | Общие типы; `PrHandoffResult` компилятивно фиксирует `merged: false`, `deployed: false`. |
| `src/workflow/WorkflowLoader.ts` | Парсит YAML-frontmatter и тело `WORKFLOW.md` (лимиты, метки, ветка, sandbox, таймаут, команды проверки, промпт-контракт). |
| `src/tracker/GitHubIssuesAdapter.ts` | Host-side адаптер GitHub Issues через `gh`: список open issues, смена меток, комментарии. |
| `src/scheduler/RuntimeState.ts` | Единственное авторитетное in-memory состояние: активные воркеры, retry, completed, blocked. |
| `src/scheduler/Scheduler.ts` | `tick()`: фильтр `ai-ready`, сортировка по номеру, лимит конкурентности, идемпотентный claim. `executeWorkerLifecycle`: retry, host validation, handoff/blocked. `reconcileAfterRestart`: возвращает зависшие `ai-in-progress` в очередь. |
| `src/workspace/WorktreeManager.ts` | Создаёт/переиспользует `git worktree` в `workspace.root` (по умолчанию `../.agent-workspaces`), ветка `agent/issue-N`, проверка выхода пути за пределы workspace. |
| `src/agent/CodexAppServerClient.ts` | JSON-RPC 2.0 клиент для `codex app-server --listen stdio://`: `initialize` → `thread/start` → `turn/start` → ожидание `turn/completed`. Санитизирует env, создаёт изолированный HOME только с конфигом Codex, удаляет его после сессии. |
| `src/agent/AgentRunner.ts` | Собирает промпт из `WORKFLOW.md` + issue + предыдущего вывода упавшей проверки; вызывает `CodexAppServerClient`. |
| `src/handoff/Validation.ts` | `runWorkspaceValidation` — сам запускает команды из `WORKFLOW.md`; `workspaceHasChanges` — запрещает PR без реальных изменений. |
| `src/handoff/PullRequestPublisher.ts` | Коммит и push ветки на хосте, `gh pr create`/`gh pr edit` с evidence-body. Методов merge/deploy нет. |
| `src/observability/StructuredLogger.ts` | JSONL-события для трейса эксперимента. |

## Жизненный цикл задачи

1. `Scheduler.tick()` выбирает `OPEN` issue с меткой `ai-ready`, без `blocked`/`human-review`/`ai-in-progress`.
2. Если активных воркеров меньше `max_concurrent_agents`, задача получает воркера и `git worktree` с веткой `agent/issue-N`; метка меняется на `ai-in-progress`.
3. `CodexAppServerClient` поднимает отдельный `codex app-server`, создаёт эфемерный thread в `cwd` worktree с `approvalPolicy: never` и `sandbox: workspace-write`, отправляет промпт и ждёт `turn/completed`.
4. После завершения сессии оркестратор проверяет, что в worktree есть изменения, и сам запускает команды валидации из `WORKFLOW.md`.
5. Если проверки зелёные — публикует PR с summary, diff-stat и сырым выводом проверок; issue переходит в `human-review`.
6. Если проверка или сессия упала — фиксирует событие, передаёт сырой вывод в следующую попытку (до `max_retries`), затем ставит `blocked` и комментирует issue с диагностикой.

## CLI

```bash
node src/main.ts \
  --repo=<owner/repo> \
  --repo-root=<путь-к-клону-репозитория-с-WORKFLOW.md> \
  [--log=<файл.jsonl>] \
  [--poll-ms=5000] \
  [--once | --drain]
```

- `--once` — один `tick()`, затем дождаться всех запущенных воркеров и выйти.
- `--drain` — опрашивать трекер, пока есть активные воркеры или eligible-задачи; при каждом опросе проверяются идемпотентность и лимит конкурентности. Удобно для воспроизводимого эксперимента.
- Без флагов — бесконечный цикл опроса.

## Модель и sandbox

- Модель и провайдер по умолчанию берутся из конфигурации Codex на хосте (`~/.codex/config.toml`). В `WORKFLOW.md` можно задать `agent.model`, `agent.sandbox` (`workspace-write` по умолчанию) и `agent.timeout_ms`.
- Временный `HOME` агента содержит только `config.toml`, `auth.json`, `models.json` из `~/.codex`; `~/.config/gh`, `~/.ssh`, `gh`-кэш и переменные с токенами туда не попадают.
- `networkAccess: false` в sandbox policy; агент работает офлайн внутри worktree.
- Хост-процессы (`gh`, `git push`) используют обычное окружение пользователя и остаются вне досягаемости агента.

## Тесты

```bash
node --test tests/*.test.ts
```

- `tests/readiness-7-gates.test.ts` — детерминированный сценарий на реальных `git worktree` и реальном `npm test` с simulated tracker/runner/publisher: параллельность, изоляция, лимит 2, провал → retry → исправление, `Blocked`, restart reconcile, очистка секретов, отсутствие merge/deploy.
- `tests/workflow-contract.test.ts` — парсинг `WORKFLOW.md`, санитизация env, определение изменений в worktree.

`npm run typecheck` требует установленных `typescript` и `@types/node` (`npm install` в этой папке; в родительском воркспейсе они уже могут быть).
