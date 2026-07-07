# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`crashlytics-doctor` (Crashlytics-Doctor) is a **read-only** crash-triage CLI. Given a project id and a Crashlytics issue id, it fetches the issue via the Firebase Crashlytics MCP server, has an agent explore the target repo locally, and emits a root-cause diagnosis + suggested fix as Markdown. It never edits the target repo — the prompt in `agent.ts` enforces read-only, and the tool itself only *reads* target repos.

## Commands

```bash
npm install
npm run dev -- list                                    # list registered projects
npm run dev -- issues <project> [--top N --type fatal,nonfatal,anr --days N --json]
npm run dev -- issues --all --top N                              # survey every registered project
npm run dev -- diagnose <project> <issueId> --out ./reports
npm run dev -- diagnose <project> --top N --out ./reports        # auto-pick top N crashes, diagnose each
npm run dev -- diagnose --all --top N --out ./reports            # diagnose top N across every project
npm run dev -- diagnose <project> <issueId> --backend claude     # use Claude Code instead of agy (default agy)
npm run dev -- prompt <project> <issueId>                        # print the diagnosis prompt (for interactive agy)
npm run dev -- mcp-setup <project> [--teardown]                  # persistently install/remove crashlytics MCP for interactive agy
npm run dev -- diagnose <project> <issueId> --skip-permissions   # only if agy hangs on tool-approval prompts
npm run build         # tsc -> dist/
npm start -- ...      # run the built CLI (node dist/cli.js)
```

There is **no test suite, linter, or CI** configured. `npm run dev` uses `tsx` to run TypeScript directly; prefer it for iteration.

## Architecture

Four source files, deliberately small and layered:

- `src/cli.ts` — commander entrypoint (`list`, `issues`, `diagnose`). Thin: resolves the project, then either lists issues or drives diagnosis.
- `src/config.ts` — loads `config/projects.yaml`, resolves a project to absolute paths, and **layers context files** (platform-common first, then project-specific) into one string via `buildContext`.
- `src/agent.ts` — the **only backend-specific file** (agy). Builds the prompt and drives the agent runtime for diagnosis.
- `src/crashlytics.ts` — **backend-agnostic** direct MCP client (see below). Used for issue listing, independent of agy.
- `src/types.ts` — config/project types and the `Platform` registry.

### Two paths to Crashlytics data — keep them separate

1. **Diagnosis** goes through **agy** (`agent.ts`): agy calls the crashlytics MCP tools itself, driven by the prompt. This spends agy free-tier quota.
2. **Issue listing** (`issues`, `diagnose --top`) goes through **`crashlytics.ts`**, which spawns the `firebase-tools mcp` server and speaks JSON-RPC over stdio *directly* — deterministic, and **off agy quota**. `withCrashlyticsMcp` handles the handshake and cleanup.

Two hard constraints of `firebase-tools mcp` that both paths must respect:
- **No `--project` flag** — passing it throws. The active project is set *only* via a `.firebaserc` in the server's `--dir`. `crashlytics.ts` writes one into a throwaway temp dir; `agent.ts` writes one into the target repo via `withFirebaseRc` and restores it. (This is the "`--project` bug" the README/agy logs hit.)
- **Every crashlytics tool needs an `appId`** (Firebase App Id like `1:…:ios:…`), *not* the project id. `resolveAppId` auto-discovers it via `firebase_list_apps`, matching on platform; pin `appId` in `projects.yaml` only when a project has >1 app of its platform.

The `crashlytics_get_report` (`report: "topIssues"`) result is YAML whose `groups` field is itself a block-scalar YAML string — `fetchTopIssues` parses it twice with the `yaml` dep. There is **no** `list_issues` MCP tool; `topIssues` (or deduped `list_events`) is the only way to enumerate crashes.

### Backend is swappable; everything else is engine-agnostic

Per the README, the backend has been Claude Agent SDK → Gemini CLI → **agy (Antigravity CLI)**. Two backends now co-exist, selected per-run: **`agy`** (default; free Google login, zero-billing) and **`claude`** (`claude -p`; runs on the user's Claude plan). Resolution order is CLI `--backend` > `projects.yaml` `backend:` > `DEFAULT_BACKEND` (`agy`). Both live in `src/agent.ts` — keep all engine-specific logic confined there; the rest of the tool stays engine-agnostic.

`buildPrompt`, `crashlyticsServerEntry`, `withFirebaseRc`, and `extractReport` are **shared** across both backends. What differs:
- **MCP wiring.** agy can only load servers from the mutated HOME-level config (`withHomeMcpConfig`). claude takes a scoped `--mcp-config <file>` (`withClaudeMcpConfig` writes a throwaway temp file, `--strict-mcp-config` isolates it) — **no global file is ever touched**.
- **Read-only enforcement.** agy relies on the prompt. claude passes `--allowedTools "Read,Grep,Glob,mcp__crashlytics"`, so Bash/Edit/Write are auto-denied at the harness level (headless can't prompt).
- **Model/permissions.** Per-backend config is `agyModel`/`agyExtraArgs` vs `claudeModel`/`claudeExtraArgs`; CLI `--model` and `--skip-permissions` map to whichever backend is active.

Both still require `withFirebaseRc` (the firebase-tools MCP server has no `--project` flag regardless of backend).

### agy MCP wiring — the central quirk

agy only spawns MCP servers listed in the **HOME-level** `mcp_config.json` (project-local config is discovered but silently ignored). So `withHomeMcpConfig` in `agent.ts`:
1. Locates the home config (`~/.gemini/config/mcp_config.json` post-migration, else `~/.gemini/antigravity-cli/mcp_config.json`).
2. Merges in a `crashlytics` server entry (an `npx firebase-tools@latest mcp --only crashlytics` invocation).
3. Runs the agent, then **restores the file byte-for-byte** (or deletes it if we created it) in a `finally`.

This mutates a user-global file for the duration of a run. Any change here must preserve the exact save/restore guarantee — the user's own MCP servers must survive untouched.

Other agy caveats coded around in `agent.ts`: print mode (`-p`) pins the model and can drop stdout under subprocesses (we warn on empty stdout + exit 0); non-TTY runs can hang on approvals (`--skip-permissions` maps to `--dangerously-skip-permissions`).

### Platform is a first-class, code-free extension point

`Platform` (`ios | android`) in `types.ts` maps to exactly one shared context file via `PLATFORM_COMMON_CONTEXT`. **No CLI logic branches on platform** — platform only selects which common context gets layered in. Adding a new iOS project needs zero code: a `contexts/<project>.md` file + a `projects.yaml` entry. Adding Android needs three edits only: extend the `Platform` type, add `contexts/_android-common.md`, register the project. Preserve this no-branching invariant.

### Contexts drive diagnosis quality

`contexts/*.md` are the agent's domain knowledge, not docs. `_ios-common.md` holds signal→cause heuristics (e.g. `EXC_BAD_ACCESS` → dangling pointer / missing `[weak self]`); per-project files (see `_example-project.md`) hold repo structure (module layout, architecture pattern) so the agent locates code fast. Per-project context files and `config/projects.yaml` are gitignored (private); `projects.example.yaml` and `_`-prefixed contexts are the committed templates. Improving diagnosis usually means editing these files, not the TypeScript.

## Conventions & gotchas

- **ESM + NodeNext**: relative imports must use the `.js` extension even in `.ts` sources (e.g. `import { diagnose } from "./agent.js"`).
- Paths in `projects.yaml` support a leading `~` and are resolved relative to the tool ROOT if not absolute (`expandPath` in `config.ts`).
- `.gitignore` ignores **all `*.json`** except `package.json`/`package-lock.json`/`tsconfig.json` — service-account keys and configs stay out of git by default. `reports/`, `dist/`, `node_modules/`, `.env` are also ignored.
- Reports are written as `<project>-<YYYY-MM-DD>-<crashFile>.md` under the `--out` dir (see `reportPath`/`crashFileSlug` in `cli.ts`). The crash file's basename is extracted from the report's `## 근거` section; it falls back to the issue id when none is found, and appends a short issue id on a same-day/same-file collision so nothing is silently overwritten. Diagnostic/status output goes to **stderr**; the report itself goes to **stdout**.
