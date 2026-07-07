# Crashlytics-Doctor

**English** | [한국어](./README.ko.md)

Read-only crash triage across multiple mobile projects. Fetches a Crashlytics
issue via the Firebase MCP server, explores the relevant local repo with
**Antigravity CLI (agy)**, and returns a root-cause diagnosis + suggested fix.
**It never edits your code.**

> Backend history: Claude Agent SDK → Gemini CLI → agy (after Google shut down
> Gemini CLI for individual accounts on 2026-06-18). Only `src/agent.ts`
> changes between backends; everything else is engine-agnostic.

## Layout

```
~/repos/
├─ <target repos>          ← diagnosis targets (read-only)
└─ crashlytics-doctor/     ← this tool
     ├─ config/projects.yaml   # registry: Firebase → repo → platform
     ├─ contexts/               # shared + per-repo diagnostic knowledge
     └─ src/
```

## Setup

```bash
npm install

# register your projects (projects.yaml is gitignored — it holds real
# Firebase project ids and local repo paths)
cp config/projects.example.yaml config/projects.yaml

# Antigravity CLI (the agent runtime) — free Google account login works
curl -fsSL https://antigravity.google/cli/install.sh | bash   # installs ~/.local/bin/agy
agy      # first run: sign in with Google, then quit

# Crashlytics MCP auth
npm install -g firebase-tools
firebase login
```

## Use

```bash
npm run dev -- list                       # registered projects
npm run dev -- issues <project>           # top crashes (pick an issue id) — no agy quota
npm run dev -- issues --all --top 5       # survey every registered project at once
npm run dev -- issues <project> --top 20 --type fatal,nonfatal --days 14
npm run dev -- diagnose <project> <issue-id> --out ./reports
npm run dev -- diagnose <project> --top 3 --out ./reports   # auto-pick + diagnose top N
npm run dev -- diagnose --all --top 2 --out ./reports       # diagnose top N across every project
# only if the run hangs waiting for tool approvals:
npm run dev -- diagnose <project> <issue-id> --skip-permissions
```

### Interactive fallback (when headless print-mode drops output)

Some agy versions drop stdout in print mode (`-p`) — the run exits 0 but emits
nothing, so `diagnose` fails with "did not produce a valid report". When that
happens, diagnose interactively instead:

```bash
npm run dev -- mcp-setup <project>          # install the crashlytics MCP into agy's HOME config
cd <repo> && agy                            # open agy interactively in the repo
# /mcp   → confirm 'crashlytics' is connected
npm run dev -- prompt <project> <issue-id>  # print the prompt; paste it into agy
npm run dev -- mcp-setup <project> --teardown   # remove the entry when done
```

`issues` (and `diagnose --top`) call the Crashlytics MCP server **directly**
over stdio — deterministic and off the agy free-tier quota. Only the diagnosis
step spends agy quota. Issue listing needs the project's **Firebase App Id**;
it is auto-discovered via `firebase_list_apps`, or pin `appId:` in
`projects.yaml` if a project has more than one app of its platform.

## How the MCP wiring works (agy quirk)

agy reads MCP servers from a dedicated `mcp_config.json`. As of v1.0.x the
project-local config is discovered but silently ignored — only the HOME-level
file actually spawns servers. So Crashlytics-Doctor **merges** a `crashlytics` entry
into `~/.gemini/antigravity-cli/mcp_config.json` (or the post-migration
`~/.gemini/config/mcp_config.json`) for the duration of the run, then restores
the previous file exactly. Your own MCP servers are untouched.

## Known agy caveats

- Print mode (`-p`) pins the model (Gemini 3.5 Flash); no headless model override.
- Some agy versions dropped stdout in print mode under subprocesses; Crashlytics-Doctor
  warns if that happens (fallback: run `agy` interactively in the repo).
- Free-tier quota is aggressive and shared across Antigravity surfaces; check `/usage`.
- Headless runs can hang on tool-approval prompts; `--skip-permissions` bypasses
  (it maps to `--dangerously-skip-permissions`, so prefer running without it).

## Verify data access FIRST (gate)

```bash
npx firebase-tools@latest mcp --only crashlytics --generate-tool-list
```

Then, to check the MCP actually connects inside agy: `cd <repo> && agy`, type `/mcp`.

## Adding projects / platforms

- Another iOS project: add `contexts/<project>.md` (start from
  `contexts/_example-project.md`) + a `projects.yaml` entry. No code.
- Android later: add `"android"` to `Platform` in `src/types.ts`, create
  `contexts/_android-common.md`, register with `platform: android`.
- Per-project context files are gitignored (they describe your private repos);
  only `_`-prefixed shared files are committed.

## License

[MIT](./LICENSE)
