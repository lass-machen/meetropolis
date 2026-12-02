# AGENTS.md — Meetropolis

Meetropolis is an open-source virtual office (proximity AV, Phaser 2D,
Colyseus); server AGPL-3.0, web/shared MIT ([LICENSING.md](LICENSING.md)).
Single tool-neutral guide; `CLAUDE.md` symlinks here — no other tool-specific
rule files (`.cursorrules`, per-tool CLAUDE overrides, etc.). Layout:
`apps/{server,web,npc-service,loadtest}`, `packages/shared`, `scripts/` —
[README.md](README.md#repo-structure).

## Essential commands

```bash
npm install
npm run dev                 # server + web
npm run build
npm run lint                # ESLint + budget gate + lint-stats
npm run format
npm -w @meetropolis/web run test
npm -w @meetropolis/server run test
npm run generate && npm run prisma:migrate
```

More: [CONTRIBUTING.md](CONTRIBUTING.md#development-commands).

## Code quality

- TypeScript `strict`; no `any`, no `as unknown as` casts.
- No swallowed errors. Every caught exception is handled or re-thrown with context.
- Single quotes, semicolons, 2-space indent; `PascalCase.tsx` / `camelCase.ts`; no `apps/*` → `packages/*`; React/Phaser/realtime via `apps/web/src/game/bridge.ts`.
- Details: [docs/code-quality.md](docs/code-quality.md), [LIBRARY_BOUNDARIES.md](LIBRARY_BOUNDARIES.md).

## LoC budgets

Enforced by `scripts/enforce-budgets.js` in `npm run lint`; hard limit blocks lint.

| File type                            | Target       | Hard limit |
| ------------------------------------ | ------------ | ---------- |
| React / TS / server files            | 400 LoC      | 600 LoC    |
| Phaser scene files                   | 300 LoC      | 800 LoC    |
| Utility modules                      | 300 LoC      | 450 LoC    |
| Functions / components               | 50 LoC       | 80 LoC     |
| Composite hooks (`use*Composite.ts`) | 120 LoC body | —          |

Legit exceptions go in `.budgetignore` with rationale. Do not grow listed
files without discussion; split before merging if you hit the hard limit.

## Testing

[TEST_STRATEGY.md](TEST_STRATEGY.md): unit next to modules; integration on server; E2E (Playwright) in `apps/web/e2e/`.

## Commits and pull requests

Conventional Commits (`commitlint` Husky hook): subject **lower-case**, imperative, no period. DCO via `git commit --signoff`. No `--no-verify`. Details: [CONTRIBUTING.md](CONTRIBUTING.md).

## Closed-source module boundaries

Closed source only via loaders — never direct imports. No `@tauri-apps` in `apps/web/`. Server (`apps/server/src/`): tenancy, billing, admin, email, telemetry, transcription loaders. Web (`apps/web/src/lib/`): enterpriseWeb, brand, desktop, telemetry; plus `apps/web/optional-submodules.ts`. [LIBRARY_BOUNDARIES.md](LIBRARY_BOUNDARIES.md), [`compliance/policy.json`](compliance/policy.json).

## Security

Never commit secrets; use `.env.example` placeholders ([SECURITY.md](SECURITY.md)).
Agents: small focused edits; survey first; then `npm run lint` + `npm run typecheck`.
No new runtime deps without reason/license in the PR.
[docs/code-quality.md](docs/code-quality.md#agent-guidance).
