# Graphite workbench

Graphite is a product skin on the existing Code OSS workbench. Native Grid, SplitView, Monaco, terminal, welcome page, command palette, extension compatibility, and user settings remain the infrastructure. The implementation uses the existing TypeScript/DOM workbench components; it does not add a second frontend build, a global CSS reset, React, Radix, or Motion. Those libraries remain an option for a future component that benefits from them, rather than a requirement to render the current assistant.

## What is implemented

- Graphite Dark and Graphite Light, matching syntax colors, a Lucide product-icon theme, and a separate file-icon theme.
- Scoped shell styling on Modern UI, connected editor tabs, existing native density controls, short interruptible state transitions, optional translucent menus, high-contrast theme compatibility, and reduced-motion handling.
- Bundled Inter, Vazirmatn, and JetBrains Mono with their licenses. Explicit editor font settings continue to take precedence over the new default.
- One primary AI Chat surface. Set `aiChat.primaryAssistant` to `false` to also expose the original Chat view. `Ctrl+Alt+I` opens the primary assistant on Windows/Linux.
- Saved model connections, native searchable model selection, a cancellable connection test, and endpoint-scoped secret storage for API keys.
- Workspace-local conversations, search, rename, delete, drafts, attached context, response model labels, and restoration of assistant visibility and width.
- Multiple context chips, current file/selection attachment, workspace-file search with `@`, an expanding input, and sent-prompt recall with `Alt+Up`/`Alt+Down`.
- Streamed Markdown, bidirectional prose, isolated left-to-right code, syntax highlighting, copy/open/compare actions, request cancellation, preserved failed prompts, and retry.
- Separate Chat, Plan, and Agent behavior. Agent can list folders, read files, read editor diagnostics, and propose a unique text replacement in an existing workspace file. A run has at most eight model/tool steps.
- Native diff previews, accept/reject controls, version/content checks before applying, and a native undoable edit. Accepting a change leaves normal editor save behavior in place. Pending review cards are retained with the conversation when they fit the history bounds.

## Run the web workbench

From the repository root:

```powershell
corepack pnpm run build-fast --client-only
node test/graphite/preview.mjs
```

Open `http://127.0.0.1:9847/`. This is the real web workbench, with a temporary in-memory example workspace and the built-in Graphite extension. It is not an exported mockup and does not edit the local project. The port can be set with `GRAPHITE_PREVIEW_PORT`.

## Validate

With the preview server running:

```powershell
node test/graphite/smoke.mjs
```

The smoke test launches the installed Chrome, starts an isolated local fake model provider, and exercises connection setup, attachments, Persian responses, code actions, persistence, errors/retry, streaming cancellation, Agent tools, diff review, apply/undo, light theme, and a narrow reduced-motion viewport. It does not call a paid model. Set `GRAPHITE_BROWSER=msedge` to use Edge instead. Screenshots and a compact result record are saved under `test/graphite/screenshots/`.

```powershell
corepack pnpm run typecheck-client
corepack pnpm run oxlint src/vs/workbench/contrib/aiChat src/vs/workbench/contrib/modernUI/browser/graphiteUI.contribution.ts
corepack pnpm run stylelint src/vs/workbench/contrib/aiChat/browser/media/aiChat.css src/vs/workbench/contrib/modernUI/browser/media/graphite.css
corepack pnpm run test-node --run src/vs/workbench/contrib/aiChat/test/common/aiChatProtocol.test.ts --run src/vs/workbench/contrib/aiChat/test/common/aiChatSession.test.ts --run src/vs/workbench/contrib/aiChat/test/browser/aiChatService.test.ts --run src/vs/workbench/contrib/aiChat/test/browser/aiChatTools.test.ts
```

## Ownership and configuration

| Area | Owner |
| --- | --- |
| Shell classes, product defaults, density command | `src/vs/workbench/contrib/modernUI/browser/graphiteUI.contribution.ts` |
| Scoped shell styles and local fonts | `src/vs/workbench/contrib/modernUI/browser/media/graphite.css` |
| Theme colors and icon mappings | `extensions/theme-graphite/` |
| Session state, saved connections, model/Agent loop | `src/vs/workbench/contrib/aiChat/browser/aiChatService.ts` |
| Workspace tools and native edit review | `src/vs/workbench/contrib/aiChat/browser/aiChatTools.ts` |
| Presentation and input interaction | `src/vs/workbench/contrib/aiChat/browser/aiChatView.ts` |
| Protocol, bounded history restoration, complete-code parsing | `src/vs/workbench/contrib/aiChat/common/` |

`graphite.enabled` controls the additional shell typography and styling. `graphite.translucentMenus` enables the optional menu treatment. `graphite.adaptiveLayout` temporarily collapses the file sidebar below a 1100-wide window when the assistant is visible and restores it at 1180; manual visibility changes take precedence. New workspaces start with a 240-wide file sidebar. Layout density continues to use `window.density.layout` (`default` or `compact`); the command **Graphite: Toggle Compact Layout** changes it. All color/icon/font defaults use the configuration system, so explicit profile/user/workspace preferences retain priority.

Normal builds use checked-in assets and need no asset downloads. Maintainers can regenerate the pinned Lucide/font assets with `node build/graphite/sync-assets.mjs`. Versions and upstream locations are pinned in that script; license files sit beside the assets.

## Boundaries of this version

Agent does not run terminal commands, install dependencies, delete files, or silently apply changes. It uses the OpenAI-compatible text protocol described in its system instruction, so provider compliance must also be checked against the intended real models. Plan produces a planning response and does not run tools. The web fixture validates the actual workbench UI and services with a deterministic provider; it does not prove native Electron packaging, GPU performance, native glass effects, or compatibility with every model provider. Native desktop validation requires the repository's Electron and built-in-extension prerequisites; packaging on Windows also requires the Windows SDK.

The native welcome page supplies recent projects and project creation, and the assistant restores the last workspace conversation. A bespoke branded start editor, a visual task board, React component islands, terminal-capable autonomous agents, and a release installer are not part of this implementation. No performance-regression claim is made without an unmodified baseline.
