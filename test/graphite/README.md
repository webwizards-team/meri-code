# Meri Code workbench

Meri Code is a project-focused interface on the Code OSS workbench. A horizontal project bar and a dedicated Home editor provide its own entry points; native Grid, SplitView, Monaco, terminal, command palette, extension compatibility, and user settings remain the infrastructure. The implementation uses the existing TypeScript/DOM workbench components without a second frontend build or a global CSS reset.

## What is implemented

- Meri Code Light by default and an optional Meri Code Dark, with neutral surfaces, restrained borders, monochrome primary actions, matching syntax colors, a Lucide product-icon theme, and a separate file-icon theme. Explicit theme preferences take precedence over the default.
- Scoped shell styling on Modern UI, connected editor tabs, existing native density controls, short interruptible state transitions, optional translucent menus, high-contrast theme compatibility, and reduced-motion handling.
- A horizontal Meri Code project bar with Home, Files, Search, Changes, and a searchable Tools menu. Native view switching moves to the top of the sidebar by default, retaining access to extension-contributed views. Explicit layout preferences take precedence.
- A native Home editor with the current project, actual recently opened workspace files, recent projects, file creation, command search, and assistant entry points. It restores and splits like other editor tabs, adapts to narrow editor groups, and opens on startup only when no editor is restored and no explicit startup preference is set.
- Bundled Inter, Vazirmatn, and JetBrains Mono with their licenses. The interface font takes precedence over platform defaults; explicit editor font settings continue to take precedence over the default.
- One primary AI Chat surface. Set `aiChat.primaryAssistant` to `false` to also expose the original Chat view. `Ctrl+Alt+I` opens the primary assistant on Windows/Linux.
- Saved model connections, native searchable model selection, a cancellable connection test, and endpoint-scoped secret storage for API keys.
- Connected apps: detect a running OpenCode V2 service and use its project-specific provider/model catalog and reasoning variants without copying provider credentials. Ollama and LM Studio can also supply their local model catalogs.
- Model reasoning levels replace response-detail presets. OpenCode supplies the exact variants for each model, including custom IDs. Direct API connections can declare their documented levels under Advanced connection settings; the selected level is sent as a provider reasoning parameter.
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

Open `http://127.0.0.1:9847/`. This is the real web workbench, with a temporary in-memory example workspace and the built-in Meri Code theme extension. It is not an exported mockup and does not edit the local project. The port can be set with `GRAPHITE_PREVIEW_PORT`.

Append `?home` to start with Home instead of the sample file. `GRAPHITE_PREVIEW_URL` points the smoke test at a different preview address.

## Validate

With the preview server running:

```powershell
node test/graphite/smoke.mjs
node test/graphite/apps.smoke.mjs
node --test test/graphite/applicationBridge.test.mjs test/graphite/modelProxy.test.mjs
```

The smoke test launches the installed Chrome, starts an isolated local fake model provider, and exercises project navigation, Home and its recent files, native tools, startup/restoration/splitting, connection setup, attachments, Persian responses, code actions, persistence, errors/retry, streaming cancellation, Agent tools, diff review, apply/undo, light/dark/high-contrast themes, keyboard navigation, compact density, reduced motion, and both initial and resized narrow windows. It does not call a paid model. Set `GRAPHITE_BROWSER=msedge` to use Edge instead. Screenshots and a compact result record are saved under `test/graphite/screenshots/`; set `GRAPHITE_ARTIFACTS_DIR` to save a separate run without overwriting those artifacts.

```powershell
corepack pnpm run typecheck-client
corepack pnpm run oxlint src/vs/workbench/contrib/aiChat src/vs/workbench/contrib/modernUI/browser/graphiteUI.contribution.ts
corepack pnpm run stylelint src/vs/workbench/contrib/aiChat/browser/media/aiChat.css src/vs/workbench/contrib/modernUI/browser/media/graphite.css
corepack pnpm run test-node --run src/vs/workbench/contrib/aiChat/test/common/aiChatProtocol.test.ts --run src/vs/workbench/contrib/aiChat/test/common/aiChatSession.test.ts --run src/vs/workbench/contrib/aiChat/test/browser/aiChatService.test.ts --run src/vs/workbench/contrib/aiChat/test/browser/aiChatTools.test.ts
```

## Ownership and configuration

Open **Model Settings → Detect OpenCode**, then select an available model. Keep OpenCode V2 running and configure providers there. Meri Code discovers its authenticated local service using the official `@opencode/client/service` API; neither provider keys nor the service password are returned to the renderer. The local web preview has a same-origin bridge; a separately hosted web app needs its host to provide that bridge. Native desktop connections use the shared-process channel. Model catalogs are scoped to the open local workspace; virtual preview workspaces use the preview server's working directory. The model menu refreshes the connected app's catalog when opened.

OpenCode text generation currently returns one completed response, rather than token streaming. Meri Code sends the conversation through a temporary OpenCode session at the chosen project and model/variant, calls the transient text-generation API, then removes that temporary session. OpenCode tools are denied; Meri Code continues to own workspace actions and their existing approval controls. Other apps need a supported local API or their own adapter; installation alone does not make a closed application callable.

The connected-app changes were checked with TypeScript, targeted linting, protocol/service tests, browser interaction tests, and one short request through the installed OpenCode V2 service. Native Electron window behavior was not exercised. The full layer check reaches existing missing `electron` / `original-fs` type declarations in the Electron main configuration; the main client type check passes.

| Area | Owner |
| --- | --- |
| Shell classes, product defaults, density command | `src/vs/workbench/contrib/modernUI/browser/graphiteUI.contribution.ts` |
| Scoped shell styles and local fonts | `src/vs/workbench/contrib/modernUI/browser/media/graphite.css` |
| Project navigation and native tool entry points | `src/vs/workbench/contrib/modernUI/browser/graphiteNavigation.ts` |
| Home editor, serialization, and empty startup | `src/vs/workbench/contrib/modernUI/browser/graphiteHome.ts` |
| Theme colors and icon mappings | `extensions/theme-graphite/` |
| Session state, saved connections, model/Agent loop | `src/vs/workbench/contrib/aiChat/browser/aiChatService.ts` |
| Workspace tools and native edit review | `src/vs/workbench/contrib/aiChat/browser/aiChatTools.ts` |
| Presentation and input interaction | `src/vs/workbench/contrib/aiChat/browser/aiChatView.ts` |
| Protocol, bounded history restoration, complete-code parsing | `src/vs/workbench/contrib/aiChat/common/` |

`graphite.enabled` controls the additional shell typography and styling. `graphite.translucentMenus` enables the optional menu treatment. `graphite.adaptiveLayout` temporarily collapses the file sidebar below a 1100-wide window when the assistant is visible and restores it at 1180; manual visibility changes take precedence. New workspaces start with a 240-wide file sidebar. Layout density continues to use `window.density.layout` (`default` or `compact`); the command **Meri Code: Toggle Compact Layout** changes it. All color/icon/font defaults use the configuration system, so explicit profile/user/workspace preferences retain priority.

`graphite.workspaceNavigation` controls the project bar in the main custom title bar. Native title bars retain their native controls. `graphite.homeOnStartup` controls empty startup; **Meri Code: Open Home** remains available in the command palette. Home never replaces a restored file or an explicit `workbench.startupEditor` choice.

Normal builds use checked-in assets and need no asset downloads. Maintainers can regenerate the pinned Lucide/font assets with `node build/graphite/sync-assets.mjs`. Versions and upstream locations are pinned in that script; license files sit beside the assets.

## Boundaries of this version

Agent does not run terminal commands, install dependencies, delete files, or silently apply changes. It uses the OpenAI-compatible text protocol described in its system instruction, so provider compliance must also be checked against the intended real models. Plan produces a planning response and does not run tools. The web fixture validates the actual workbench UI and services with a deterministic provider; it does not prove native Electron packaging, GPU performance, native glass effects, or compatibility with every model provider. Native desktop validation requires the repository's Electron and built-in-extension prerequisites; packaging on Windows also requires the Windows SDK.

Home supplies project entry points through native commands, and the assistant restores the last workspace conversation. A visual task board, React component islands, terminal-capable autonomous agents, and a release installer are not part of this implementation. No performance-regression claim is made without an unmodified baseline.
