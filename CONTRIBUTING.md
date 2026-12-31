# Contributing to Meri Code

Thank you for helping improve **Meri Code** (`webwizards-team/meri-code`)!

## Ways to Contribute

- **Report bugs or UX issues** in [GitHub Issues](https://github.com/webwizards-team/meri-code/issues) using the **Bug report** template.
- **Suggest new AI workflows or IDE features** using the **Feature request** template.
- **Submit pull requests** for bug fixes, UI polish, agent capabilities, tests, or documentation.

## Development Setup

This repository uses Node.js (see [`.nvmrc`](.nvmrc)) and **pnpm** (`12.16.0`, pinned in [`package.json`](package.json)):

```powershell
corepack enable pnpm
pnpm install --frozen-lockfile
```

For fast workbench UI iteration in the browser, see [`RUN-UI.md`](RUN-UI.md).
For repository architecture and coding conventions (including `CancellationToken` usage, disposables, theming variables, and lint rules), review [`AGENTS.md`](AGENTS.md) and [`.github/copilot-instructions.md`](.github/copilot-instructions.md).

## Before Opening a Pull Request

1. Keep changes scoped and preserve existing docstrings/comments outside your change.
2. Run lint and typechecks on affected files:
   ```powershell
   node build/oxlint.ts <changed-files>
   node build/stylelint.ts <changed-css-files>
   pnpm run typecheck-client
   ```
3. Run relevant unit and Playwright UI checks (`pnpm run test-node`, `test/unit/browser/index.js`, `test/graphite/smoke.mjs`).
4. Summarize what changed and how you verified it in the PR description.
