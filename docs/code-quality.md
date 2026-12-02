# Code quality conventions

Detailed quality guidelines for Meetropolis contributors. The short checklist
lives in [AGENTS.md](../AGENTS.md); LoC budgets stay there as well.

## TypeScript

- `tsconfig.base.json` enables `strict` mode across all workspaces.
- No `any`, no `as unknown as` casts. Prefer generic types.
- When a type-unsafe edge is genuinely unavoidable (third-party library,
  runtime global, optional submodule boundary), follow the four-tier
  approach documented in [LIBRARY_BOUNDARIES.md](../LIBRARY_BOUNDARIES.md)
  before reaching for an inline `eslint-disable`.

## Style

- Single quotes, semicolons, 2-space indentation (Prettier-enforced).
- Components: `PascalCase.tsx`. Hooks and utilities: `camelCase.ts`.
- Phaser scene classes: `*Scene.ts`.

## Architecture layers

- `packages/shared` contains shared types and utilities only. No imports
  from `apps/*` into `packages/*`.
- Global UI state lives in Zustand stores under `apps/web/src/state/`.
  Component-local state stays in components or hooks.
- React (UI), Phaser (game) and Colyseus/LiveKit (realtime) are decoupled
  via a narrow bridge (`apps/web/src/game/bridge.ts`). Do not import React
  from Phaser scene files or vice versa.
- Server routes and handlers live under `apps/server/src/`. Colyseus room
  logic lives under `apps/server/src/rooms/`.

## Design principles

- Clarity over cleverness. Readable, testable code over one-liners.
- Small units. Single responsibility per function and module.
- Guard clauses over pyramid-of-doom nesting (max 3 levels deep).
- Re-use first. Check for existing components, hooks, or utilities before
  building new ones.
- No swallowed errors. Every caught exception is either handled or
  re-thrown with context.

## Linting and type checking

```bash
npm run lint           # full pipeline: ESLint + budget gate + lint-stats
npm run lint:fix       # ESLint with auto-fix
npm run typecheck      # tsc --noEmit across all workspaces
```

`lint-stats.json` records the committed warning-count baseline. If your
change increases the warning count, the `lint:stats` step fails. To
intentionally accept a new warning, update the baseline first:

```bash
npm run lint:stats:update
# then commit lint-stats.json alongside your change
```

Do not suppress ESLint rules inline without a written justification on the
same line. See [LIBRARY_BOUNDARIES.md](../LIBRARY_BOUNDARIES.md) for the
approved suppression patterns.

## Agent guidance

- Make small, focused edits. Do not reformat files that are not part of
  your task.
- Respect existing indentation and formatting. Apply only the minimum
  change needed.
- Before editing, do a brief survey of the affected module. After
  editing, confirm that `npm run lint` and `npm run typecheck` still pass.
- Do not add new runtime dependencies without stating the reason and the
  license in the PR description.
- Do not grow files that already have `.budgetignore` entries. If a file
  you are editing reaches the hard LoC limit, split it first.
- Do not bypass Husky hooks (`--no-verify`). Fix the underlying issue.
