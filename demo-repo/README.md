# Demo Repo

Мини-проект, на котором работает живой эксперимент. Содержит намеренные дефекты для задач из issue pack:

- `src/projects-api.ts` — `ProjectsStore.createProject` не отклоняет пустой title (`400`) и дубликат slug (`409`).
- `src/projects-list-view.ts` — `renderProjectsListHtml([])` не показывает empty state.

Базовый `npm test` на `main` зелёный: задачи формулируются как обычные issue с критериями приёмки, а не как заранее сломанный репозиторий.

## Контракт процесса

[`WORKFLOW.md`](WORKFLOW.md) лежит в корне репозитория и задаёт:

- метки жизненного цикла: `ai-ready` → `ai-in-progress` → `human-review` / `blocked`;
- лимит `max_concurrent_agents: 2` и `max_retries: 1`;
- `workspace.root: ../.agent-workspaces` — worktree создаются вне репозитория;
- `validation.commands: [npm test]`;
- роль агента: править только свой worktree, не коммитить/не пушить/не открывать PR, не фейкать проверки и честно сообщать о невозможном блокере.

Для агента задача — это не «почини API», а контракт: цель, критерии приёмки, ограничения, команда проверки и формат передачи результата. Примеры — в [`../experiment/issues.mjs`](../experiment/issues.mjs).

## Локальная проверка

```bash
npm test
```
