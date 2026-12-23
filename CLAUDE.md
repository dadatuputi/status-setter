# Status Setter: notes for coding agents

Read [docs/HANDOFF.md](docs/HANDOFF.md) first: code map, how a run works, decisions, known weaknesses and open work. Then [README.md](README.md) and the [design spec](docs/superpowers/specs/2026-12-18-status-setter-design.md).

- Before a push: `npm test`, `npx tsc -p .`, `npm run e2e`.
- Never put event text, real calendar data, secrets or a deployment's domain or account ids in the repo. Private scratch goes in `.cache/` (ignored).
- Secrets are set by the maintainer with `npx wrangler secret put`; never ask for their values.
- Write a failing test before each behavior change.
- Keep `docs/HANDOFF.md` current when state, decisions or known weaknesses change.

@AGENTS.md
