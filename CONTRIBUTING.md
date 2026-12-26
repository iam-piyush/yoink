# Contributing to yoink

Thank you for contributing to yoink!

## Development Setup

1. Backend (`apps/backend`): Python 3.12+, create virtualenv, install editable with dev deps (`pip install -e ".[dev]"`), run `yoink serve`.
2. Dashboard (`apps/web`): Node.js 20+, `npm install`, `npm run dev`.
3. Extension (`apps/extension`): Node.js 20+, `npm install`, `npm run build`, then load `apps/extension/dist` unpacked in Chrome (`chrome://extensions`).

## Pull Request Expectations

- Keep PRs focused on a single change.
- Update `README.md` if you change setup steps, commands, or user-facing behavior.
- Add automated tests for every bug fix and new engine/security feature.
- Do not weaken loopback binding, token auth, SSRF checks, or path containment guards.
- Run:
  - `pytest` (backend + engine + security)
  - `npm test && npm run build` (extension)
  - `npm run typecheck && npm run build` (web)

## Security Issues

Do **not** open public GitHub issues for vulnerabilities. Follow [SECURITY.md](SECURITY.md).
