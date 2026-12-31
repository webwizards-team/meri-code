<p align="center">
  <img src="src/vs/workbench/browser/media/code-icon.svg" alt="Meri Code logo" width="96" height="96">
</p>

<h1 align="center">Meri Code</h1>

<p align="center">
  <strong>An agent-first, zero-lock-in AI code editor built on Open Source Code — featuring multi-agent workflows, hybrid RAG + LSP indexing, smart complexity routing, a Visual Design Canvas, and a dual-scope Prompt Library.</strong>
</p>

<p align="center">
  <a href="https://github.com/webwizards-team/meri-code/releases/tag/windows-latest">
    <img alt="Windows Release" src="https://img.shields.io/badge/Windows_x64-v1.149.0-6d28d9?logo=windows&logoColor=white">
  </a>
  <a href="https://github.com/webwizards-team/meri-code/actions/workflows/build-win32-exe.yml">
    <img alt="Build Windows Executable" src="https://github.com/webwizards-team/meri-code/actions/workflows/build-win32-exe.yml/badge.svg">
  </a>
  <a href="LICENSE.txt">
    <img alt="MIT License" src="https://img.shields.io/badge/License-MIT-blue.svg">
  </a>
  <a href="https://github.com/webwizards-team/meri-code/issues">
    <img alt="GitHub Issues" src="https://img.shields.io/github/issues/webwizards-team/meri-code?color=7c3aed">
  </a>
</p>

<p align="center">
  <a href="#why-meri-code">Why Meri Code</a> •
  <a href="#key-capabilities">Capabilities</a> •
  <a href="#visual-showcase">Showcase</a> •
  <a href="#download--installation">Download</a> •
  <a href="#run--build-from-source">Run from Source</a> •
  <a href="#contributing">Contributing</a>
</p>

---

<p align="center">
  <img src="test/graphite/screenshots/graphite-dark.png" alt="Meri Code Dark Workbench with Autonomous Agent Execution and Inline Diff Actions" width="100%">
</p>

## Why Meri Code

Meri Code is a custom AI-native IDE based on open-source `Code - OSS` (`v1.149.0`), designed around autonomous engineering workflows without vendor lock-in:

- **Zero Forced Account Sign-In:** Opens directly to your workspace with a clean first-launch welcome flow (`Welcome to Meri Code`) — no mandatory cloud login or Copilot subscription required.
- **Bring Your Own Provider or Local Models:** Connect directly to OpenAI (Chat Completions & Responses API), Anthropic Claude, Google Gemini, Azure OpenAI, Ollama, OpenCode local catalogs, or any compatible gateway. API credentials are stored in secure IDE secret storage and never leaked into conversation history.
- **Bilingual & RTL-Ready (`English` / `Persian`):** Full automatic directionality (`dir="auto"`) across the AI chat composer, saved prompt editor, markdown responses, and voice-to-prompt dictation.
- **Curated Graphite Light & Dark UI:** Focused developer typography (`Meri Code Inter`), streamlined workspace navigation (`Files`, `Search`, `Changes`, `Tools`), and the signature purple **Meri** mascot across the app icon, custom Windows installer, and editor cursor presence.

---

## Key Capabilities

### 1. Autonomous Meri Agent, Studio & Multi-Agent Team
- **Meri & Built-In Squad:** Work directly with **Meri** (`lead`), or toggle opt-in **Agent Team** mode so Meri delegates scoped work across specialized sub-agents:
  - **Scout** (`research`): Read-only workspace and LSP/symbol explorer.
  - **Builder** (`build`): Scoped multi-file implementation engineer (`propose_edit`, `multi_edit`, `write_file`).
  - **Verifier** (`verify`): Diagnostics, caller safety, and test verification reviewer.
- **Dual-Model Planner & Worker:** Pair a stronger reasoning model for architectural planning with a faster worker model for edits to balance quality and token cost.
- **Agent Studio:** Customize up to 24 agent profiles with custom instructions, per-agent model bindings, mascot shapes, eye styles, finishes, and color palettes.
- **Safe Edit Controls & Worktree Isolation:** Review every proposed change inline or per hunk (`Accept` / `Reject` / `Compare` / `Undo`), track live `plan_tasks` checklists, respond to `ask_question` cards, or isolate Agent edits inside a temporary **Git Worktree**.

### 2. Hybrid RAG + LSP Semantic Codebase Index (`@codebase`)
- Combines structural & LSP symbol-span chunking with **BM25 lexical scoring**, dense vector cosine similarity embeddings (OpenAI, Ollama, Gemini, Azure), **Reciprocal Rank Fusion (RRF)**, and **Repo Map** import centrality — giving agents accurate multi-file context cleanly on-device.

### 3. Smart Complexity Routing (Multilingual)
- Optional prompt complexity classifier (`Auto` / `Ask first` / `Off`) analyzes each request in any language (`light`, `standard`, or `heavy`) and selects or recommends the matching capability tier model automatically to reduce unnecessary token usage.

### 4. Visual Design Canvas (Code-Only Wireframes to Production UI)
- Build responsive wireframes visually inside the editor (`Visual Design Canvas` / `/design`) using Desktop (`1280×800`), Tablet, and Mobile presets, container hierarchies (`Navbar`, `Sidebar`, `Section`, `Card`, `Modal`), UI controls, charts, data tables, smart snap guides, and per-element agent instructions.
- Rather than sending lossy screenshots to the AI, Meri Code compiles your layout into clean **Elementor-style semantic HTML5 + responsive Flexbox/CSS Grid code** with live `</> Code` preview and attaches the structured blueprint directly to Meri for accurate implementation. Layouts save to `.meri/designs/*.json`.

### 5. Saved & Categorized Prompt Library
- **Dual-Scope Storage:** Save personal prompts across all workspaces (`Profile`) alongside repo-shared team templates in `.meri/prompts.json` (`Project`).
- **Two-Level Taxonomy (`Category › Subcategory`):** Browse with a collapsible two-level tree, instant keyword search, pinning, usage tracking, and dynamic editor context variables (`{{file}}`, `{{selection}}`, `{{workspace}}`).
- **Fast Recall:** Access via the composer bookmark button, `+` menu (`Prompt Library…` / `Save Draft as Prompt…`), or slash commands (`/prompts`, `/saveprompt`, `/prompt:<slug>`).

### 6. Live Browser Preview, Element Inspector, MCP & Context Mentions
- **Integrated Browser (`/preview`):** Preview local HTML apps or localhost servers side-by-side and click live DOM elements to attach structured CSS/DOM annotations to chat, or let the autonomous browser agent inspect desktop and mobile viewports.
- **Rich `@` Mentions & Slash Commands:** `@current`, `@codebase`, `@docs` (SSRF-guarded HTTPS doc reader), `@debug` (active stack & variables), `@terminal`, `@git`, plus built-in **MCP Server Manager** (`/mcp`), `/team`, `/route`, `/compact`, `/voice`, and `/theme`.

---

## Visual Showcase

<table>
  <tr>
    <td width="50%">
      <strong>First-Launch Welcome (Zero Lock-In)</strong><br>
      <img src="test/graphite/screenshots/graphite-first-run-welcome.png" alt="Meri Code First-Run Welcome Screen">
    </td>
    <td width="50%">
      <strong>Clean Light UI & Persian / Bilingual Chat</strong><br>
      <img src="test/graphite/screenshots/graphite-light-welcome.png" alt="Meri Code Light Theme and AI Chat">
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Visual Design Canvas (Semantic HTML/CSS Output)</strong><br>
      <img src="test/graphite/screenshots/graphite-design-canvas.png" alt="Meri Code Visual Design Canvas">
    </td>
    <td width="50%">
      <strong>Saved & Categorized Prompt Library</strong><br>
      <img src="test/graphite/screenshots/graphite-prompt-library.png" alt="Meri Code Prompt Library Modal">
    </td>
  </tr>
</table>

---

## Download & Installation

Pre-built Windows x64 distributions are published via [GitHub Releases (`windows-latest`)](https://github.com/webwizards-team/meri-code/releases/tag/windows-latest):

- **`MeriCodeSetup-x64.exe`** — Custom modern Windows per-user installer featuring Desktop shortcut setup, optional `meri-code` PATH integration, win32 long-path support, and automatic uninstall detection.
- **`MeriCode-win32-x64-portable.zip`** — Standalone portable build (`Meri Code.exe`) with native modules and CLI bootstrap packed cleanly.

---

## Run & Build from Source

### Prerequisites
- **Node.js** matching [`.nvmrc`](.nvmrc) (v24.x)
- **pnpm** `12.16.0` (enforced by [`package.json`](package.json))
- **For desktop Electron native builds:** Visual Studio C++ Build Tools & Windows SDK (or platform equivalent) + Python 3.11

### Fast Browser Workbench UI Preview
For working on the Meri Code workbench UI without native Electron rebuilds (see also [`RUN-UI.md`](RUN-UI.md)):

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --dir build/rspack exec rspack serve --config rspack.serve-out.config.mts
```

### Full Desktop Build (Electron)

```powershell
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm run compile
.\scripts\code.bat
```

### Packaging Windows Distributables (`.exe`)

```powershell
node build/graphite/package-windows.mjs artifacts/MeriCode-win32-x64 --release
node build/graphite/package-installer.ts artifacts/MeriCode-win32-x64 artifacts/dist/MeriCodeSetup-x64.exe
```

### Validation & Tests

```powershell
# TypeScript check, ESLint & Stylelint
pnpm run typecheck-client
node build/oxlint.ts src/vs/workbench/contrib/aiChat
node build/stylelint.ts src/vs/workbench/contrib/aiChat/browser/media/aiChat.css

# Unit & Playwright end-to-end UI tests
pnpm run test-node
$env:GRAPHITE_BROWSER='msedge'; node test/graphite/smoke.mjs
```

---

## Documentation & Repo Guide

- [`RUN-UI.md`](RUN-UI.md) — Browser UI preview & local Electron launch guide (Persian)
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — Contribution guidelines, coding rules, and issue reporting
- [`SECURITY.md`](SECURITY.md) — Responsible vulnerability disclosure policy
- [`AGENTS.md`](AGENTS.md) — Guidelines for AI coding agents working inside this repository
- [`.github/workflows/build-win32-exe.yml`](.github/workflows/build-win32-exe.yml) — Automated Windows installer & portable release CI pipeline

---

## License & Attribution

Built by **webwizards-team** atop upstream [Visual Studio Code - Open Source (`Code - OSS`)](https://github.com/microsoft/vscode).

Licensed under the [MIT License](LICENSE.txt).
