import { spawn } from "node:child_process";
import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Backend, ResolvedProject } from "./types.js";
import { buildContext } from "./config.js";

/**
 * Diagnosis backends. Two runtimes are supported, selected per-run via
 * DiagnoseArgs.backend (CLI `--backend`, else config `backend`, else "agy"):
 *
 *  - "agy" (Antigravity CLI): free Google-account login → zero-billing. Its MCP
 *    wiring is invasive (see withHomeMcpConfig) because agy only spawns servers
 *    from the HOME-level mcp_config.json.
 *  - "claude" (Claude Code CLI, `claude -p`): runs on the user's Claude plan.
 *    MCP is passed as a scoped `--mcp-config` file (no global file mutation),
 *    and read-only is enforced at the harness level via `--allowedTools`
 *    (Read/Grep/Glob + the crashlytics server only — no Bash/Edit/Write).
 *
 * Shared across both: buildPrompt, crashlyticsServerEntry, withFirebaseRc,
 * extractReport. Everything else in this file is engine-specific.
 *
 * Antigravity CLI (agy) backend notes:
 *
 * Why agy: Google shut down Gemini CLI for free/individual accounts on
 * 2026-06-18. agy is the successor and still supports free Google-account
 * login, which is what makes a zero-billing setup possible.
 *
 * MCP wiring — IMPORTANT QUIRK:
 * agy reads MCP servers from a dedicated mcp_config.json. As of v1.0.x the
 * project-local config (<repo>/.agents/mcp_config.json) is discovered but
 * SILENTLY IGNORED — only the HOME-level config actually spawns servers
 * (github.com/google-antigravity/antigravity-cli/issues/60). So instead of
 * writing into the target repo, we MERGE our crashlytics server into the
 * user's HOME-level config for the duration of the run, then restore the
 * previous file byte-for-byte.
 *
 * Known agy caveats we code around:
 *  - `agy -p` in early versions could drop stdout under pipes/subprocesses.
 *    We capture stdout AND warn if it comes back empty despite exit 0.
 *  - Print mode pins the model (Gemini 3.5 Flash); there is no reliable
 *    headless model override, so we don't plumb a --model option.
 *  - Non-TTY runs can hang waiting for tool approvals. If that happens the
 *    user can re-run with --skip-permissions (maps to agy's
 *    --dangerously-skip-permissions). Our prompt keeps the task read-only,
 *    but prefer running without it first.
 */

interface DiagnoseArgs {
  project: ResolvedProject;
  issueId: string;
  /** Which agent runtime drives the diagnosis. */
  backend: Backend;
  /**
   * Model override. agy: an agy model name ("Claude Sonnet 4.6 (Thinking)").
   * claude: an alias ("opus") or full id ("claude-opus-4-8"). Omit for default.
   */
  model?: string;
  /** Pass the backend's --dangerously-skip-permissions (only if approvals hang). */
  skipPermissions?: boolean;
  /** Extra raw args appended to the backend invocation (escape hatch). */
  extraArgs?: string[];
}

export function buildPrompt(project: ResolvedProject, issueId: string): string {
  const context = buildContext(project);
  return [
    `<context>`,
    context,
    `</context>`,
    ``,
    `Crashlytics 이슈 "${issueId}"를 진단하세요.`,
    ``,
    `레포는 현재 작업 디렉토리입니다. 홈 디렉토리, Downloads 등 다른 위치를 뒤지지 마세요.`,
    ``,
    `단계:`,
    `1. crashlytics MCP 도구(crashlytics_get_issue, crashlytics_list_events)로 이슈와`,
    `   최근 이벤트(스택 트레이스, 영향받은 버전, 기기/OS 분포)를 가져옵니다.`,
    `2. 현재 작업 디렉토리의 레포를 탐색(READ ONLY — 파일을 생성·수정·삭제하지 말고,`,
    `   무언가를 변경하는 셸 명령도 실행하지 마세요)해 스택 트레이스가 가리키는 코드를 찾습니다.`,
    `3. 컨텍스트의 플랫폼 휴리스틱으로 근본 원인을 진단합니다.`,
    ``,
    `웹 검색 금지. crashlytics MCP 도구와 레포 파일만 사용합니다.`,
    ``,
    `출력 규칙:`,
    `- 리포트 전체를 한국어로 작성합니다. 단, 코드·식별자·파일 경로·심볼은 원문 그대로 둡니다.`,
    `- 최종 출력은 아래 리포트만 포함합니다. "I will...", "Let me check...", "먼저 ~하겠습니다"`,
    `  같은 과정 서술, 툴 호출 설명, 첫 헤딩 이전의 서두를 모두 금지합니다.`,
    `  반드시 "## 크래시 원인"으로 시작합니다.`,
    ``,
    `정확히 아래 섹션들을 Markdown으로 출력합니다:`,
    `## 크래시 원인`,
    `## 근거 (파일:라인)`,
    `## 수정 제안 (diff는 텍스트로만 — 적용하지 마세요)`,
    `## 확신도 (상 | 중 | 하) + 이유`,
    ``,
    `로그에 PII(리스팅 id, 가격, 사용자 데이터)가 나오면 출력에서 마스킹하세요.`,
  ].join("\n");
}

/** Locate agy's HOME-level MCP config (handles pre/post-migration layouts). */
function homeMcpConfigPath(): string {
  const migrated = join(homedir(), ".gemini", "config", "mcp_config.json");
  if (existsSync(migrated)) return migrated;
  return join(homedir(), ".gemini", "antigravity-cli", "mcp_config.json");
}

/**
 * Our crashlytics MCP server entry. The `mcp` subcommand has NO --project flag
 * (passing it throws ERR_PARSE_ARGS_UNKNOWN_OPTION); the active project is set
 * only via a `.firebaserc` in the server's `--dir`. Callers pass a dir that
 * contains one — the repo for headless runs (created by withFirebaseRc), or a
 * dedicated dir for interactive `mcp-setup`.
 */
function crashlyticsServerEntry(project: ResolvedProject, dir: string): object {
  const env: Record<string, string> = {};
  if (project.serviceAccountKey) {
    env.GOOGLE_APPLICATION_CREDENTIALS = project.serviceAccountKey;
  }
  return {
    command: "npx",
    args: ["-y", "firebase-tools@latest", "mcp", "--only", "crashlytics", "--dir", dir],
    ...(Object.keys(env).length ? { env } : {}),
  };
}

/**
 * Merge our crashlytics server into the HOME-level mcp_config.json, run `fn`,
 * then restore the file exactly as it was (or remove it if we created it).
 * If the user already has a server named "crashlytics", it is overridden for
 * the run and restored afterwards.
 */
async function withHomeMcpConfig<T>(
  project: ResolvedProject,
  fn: () => Promise<T>
): Promise<T> {
  const file = homeMcpConfigPath();
  const dir = join(file, "..");
  const prev = existsSync(file) ? readFileSync(file, "utf8") : null;

  let config: { mcpServers?: Record<string, object> } = {};
  if (prev) {
    try {
      config = JSON.parse(prev);
    } catch {
      throw new Error(
        `Could not parse existing ${file} — fix or move it before running.`
      );
    }
  }
  config.mcpServers = {
    ...(config.mcpServers ?? {}),
    // headless: the server reads its project from the repo's .firebaserc, which
    // withFirebaseRc creates in project.repoPath for the duration of the run.
    crashlytics: crashlyticsServerEntry(project, project.repoPath),
  };

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2), "utf8");
  try {
    return await fn();
  } finally {
    if (prev !== null) {
      writeFileSync(file, prev, "utf8"); // restore byte-for-byte
    } else {
      rmSync(file, { force: true }); // we created it; remove it
    }
  }
}

/**
 * Some agy versions mis-parse the MCP server's --project flag in headless runs.
 * Previously the agent worked around this by CREATING a .firebaserc in the repo
 * itself mid-run — burning turns/quota every single run to rediscover the same
 * fix. We do that workaround up front instead: write a .firebaserc pinning the
 * default Firebase project before the run, then restore the repo exactly.
 *
 * The tool's read-only guarantee for the TARGET repo is preserved: any
 * pre-existing .firebaserc is backed up and restored byte-for-byte, and a file
 * we created is removed afterwards.
 */
async function withFirebaseRc<T>(
  project: ResolvedProject,
  fn: () => Promise<T>
): Promise<T> {
  const file = join(project.repoPath, ".firebaserc");
  const prev = existsSync(file) ? readFileSync(file, "utf8") : null;
  const rc = { projects: { default: project.firebaseProject } };
  writeFileSync(file, JSON.stringify(rc, null, 2), "utf8");
  try {
    return await fn();
  } finally {
    if (prev !== null) {
      writeFileSync(file, prev, "utf8"); // restore byte-for-byte
    } else {
      rmSync(file, { force: true }); // we created it; remove it
    }
  }
}

/** Persistent dir holding a .firebaserc so an interactive agy MCP server knows the project. */
function interactiveConfigDir(project: ResolvedProject): string {
  return join(homedir(), ".gemini", "crashlytics-doctor", project.id);
}

/**
 * PERSISTENTLY install our crashlytics server into the HOME-level mcp_config.json
 * and leave it there (unlike withHomeMcpConfig, which restores). Used by
 * `mcp-setup` so an interactive `agy` session has the crashlytics tools — the
 * reliable fallback when headless print-mode drops stdout. Returns the config path.
 */
export function installCrashlyticsMcp(project: ResolvedProject): string {
  // A dedicated dir with a .firebaserc, since `mcp` has no --project flag.
  const rcDir = interactiveConfigDir(project);
  mkdirSync(rcDir, { recursive: true });
  writeFileSync(
    join(rcDir, ".firebaserc"),
    JSON.stringify({ projects: { default: project.firebaseProject } }, null, 2),
    "utf8"
  );

  const file = homeMcpConfigPath();
  let config: { mcpServers?: Record<string, object> } = {};
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (raw.trim()) {
    try {
      config = JSON.parse(raw);
    } catch {
      throw new Error(`Could not parse existing ${file} — fix or move it first.`);
    }
  }
  config.mcpServers = {
    ...(config.mcpServers ?? {}),
    crashlytics: crashlyticsServerEntry(project, rcDir),
  };
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2), "utf8");
  return file;
}

/**
 * Remove the crashlytics entry we installed (teardown for `mcp-setup --teardown`).
 * Other servers are left untouched. Returns the config path, or null if none exists.
 */
export function removeCrashlyticsMcp(): string | null {
  const file = homeMcpConfigPath();
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, "utf8");
  if (!raw.trim()) return file; // empty file — nothing to remove
  let config: { mcpServers?: Record<string, object> };
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(`Could not parse ${file} — remove the "crashlytics" entry manually.`);
  }
  if (config.mcpServers && "crashlytics" in config.mcpServers) {
    delete config.mcpServers.crashlytics;
    writeFileSync(file, JSON.stringify(config, null, 2), "utf8");
  }
  return file;
}

/**
 * agy sometimes streams its own process narration ("I will check…", "I am
 * waiting…") to stdout in print mode, regardless of the prompt telling it not
 * to. We capture ALL stdout, so strip that preamble deterministically: keep
 * everything from the first report heading ("## 크래시 원인") onward. If no
 * heading is found (e.g. empty/garbled output) we return the raw text so no
 * data is silently lost.
 */
function extractReport(raw: string): string {
  const lines = raw.split("\n");
  const idx = lines.findIndex((l) => /^#{1,3}\s*크래시\s*원인/.test(l.trim()));
  return idx >= 0 ? lines.slice(idx).join("\n").trim() : raw.trim();
}

/** Install-hint shown when a backend's CLI binary isn't on PATH. */
const NOT_FOUND_HINT: Record<Backend, string> = {
  agy:
    "`agy` not found. Install Antigravity CLI first:\n" +
    "  curl -fsSL https://antigravity.google/cli/install.sh | bash\n" +
    "then run `agy` once to sign in with your Google account.\n" +
    "(Installs to ~/.local/bin — make sure it's on your PATH.)",
  claude:
    "`claude` not found. Install Claude Code first:\n" +
    "  npm install -g @anthropic-ai/claude-code\n" +
    "then run `claude` once to sign in.",
};

/** Spawn a backend CLI, streaming + capturing stdout. Shared by both backends. */
function runCli(
  cmd: string,
  args: string[],
  cwd: string,
  notFoundHint: string
): Promise<{ stdout: string; code: number }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text); // live stream
    });
    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        reject(new Error(notFoundHint));
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => resolvePromise({ stdout, code: code ?? 1 }));
  });
}

/**
 * claude backend: read-only tool allowlist. In `-p` mode any tool NOT listed is
 * auto-denied (headless can't prompt), so this enforces the read-only guarantee
 * at the harness level — no Bash/Edit/Write. `mcp__crashlytics` allows every
 * tool from our crashlytics MCP server (named "crashlytics" in the config).
 */
const CLAUDE_READONLY_TOOLS = "Read,Grep,Glob,mcp__crashlytics";

/**
 * Write a scoped MCP config file exposing only our crashlytics server, run `fn`
 * with its path, then delete it. Unlike agy, claude accepts `--mcp-config <file>`
 * directly, so we never touch any global/user config. The server still reads its
 * Firebase project from the repo's `.firebaserc` (via `--dir`), which
 * withFirebaseRc creates for the duration of the run.
 */
async function withClaudeMcpConfig<T>(
  project: ResolvedProject,
  fn: (configPath: string) => Promise<T>
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "crashlytics-doctor-mcp-"));
  const file = join(dir, "mcp_config.json");
  const config = {
    mcpServers: { crashlytics: crashlyticsServerEntry(project, project.repoPath) },
  };
  writeFileSync(file, JSON.stringify(config, null, 2), "utf8");
  try {
    return await fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run diagnosis through agy (Antigravity CLI). MCP via HOME-level config. */
function runAgyDiagnosis(
  project: ResolvedProject,
  prompt: string,
  opts: { model?: string; skipPermissions?: boolean; extraArgs?: string[] }
): Promise<{ stdout: string; code: number }> {
  const args = ["-p", prompt];
  if (opts.model) args.push("--model", opts.model);
  if (opts.skipPermissions) args.push("--dangerously-skip-permissions");
  if (opts.extraArgs?.length) args.push(...opts.extraArgs);
  return withHomeMcpConfig(project, () =>
    runCli("agy", args, project.repoPath, NOT_FOUND_HINT.agy)
  );
}

/** Run diagnosis through Claude Code (`claude -p`). MCP via scoped config file. */
function runClaudeDiagnosis(
  project: ResolvedProject,
  prompt: string,
  opts: { model?: string; skipPermissions?: boolean; extraArgs?: string[] }
): Promise<{ stdout: string; code: number }> {
  return withClaudeMcpConfig(project, (configPath) => {
    const args = [
      "-p",
      prompt,
      "--mcp-config",
      configPath,
      "--strict-mcp-config",
      "--allowedTools",
      CLAUDE_READONLY_TOOLS,
    ];
    if (opts.model) args.push("--model", opts.model);
    if (opts.skipPermissions) args.push("--dangerously-skip-permissions");
    if (opts.extraArgs?.length) args.push(...opts.extraArgs);
    return runCli("claude", args, project.repoPath, NOT_FOUND_HINT.claude);
  });
}

/** Backend-specific message for a non-zero exit. */
function exitErrorHint(backend: Backend, code: number): string {
  if (backend === "claude") {
    return (
      `claude exited with code ${code}. Check sign-in (run \`claude\` once), ` +
      `usage/limits, and that npx can reach firebase-tools for the MCP server.`
    );
  }
  return (
    `agy exited with code ${code}. Check sign-in (run \`agy\` once), quota (/usage), ` +
    `and MCP status (run \`agy\` in the repo, then /mcp).`
  );
}

/** Backend-specific message when exit 0 yields no valid report. */
function emptyReportHint(backend: Backend, repoPath: string): string {
  if (backend === "claude") {
    return (
      "claude exited 0 but did not produce a valid report (no \"## 크래시 원인\" " +
      "heading). Re-run this issue on its own, or run claude interactively:\n" +
      `  cd ${repoPath} && claude`
    );
  }
  return (
    "agy exited 0 but did not produce a valid report (empty or narration-only " +
    "stdout — a known agy print-mode quirk, worse on long runs). " +
    "Re-run this issue on its own, or run agy interactively:\n" +
    `  cd ${repoPath} && agy`
  );
}

export async function diagnose({
  project,
  issueId,
  backend,
  model,
  skipPermissions,
  extraArgs,
}: DiagnoseArgs): Promise<string> {
  const prompt = buildPrompt(project, issueId);
  const opts = { model, skipPermissions, extraArgs };

  // Both backends need the repo's .firebaserc (the firebase-tools MCP server has
  // no --project flag); each brings its own MCP wiring inside runCli.
  const { stdout, code } = await withFirebaseRc(project, () =>
    backend === "claude"
      ? runClaudeDiagnosis(project, prompt, opts)
      : runAgyDiagnosis(project, prompt, opts)
  );

  if (code !== 0) {
    throw new Error(exitErrorHint(backend, code));
  }
  const report = extractReport(stdout);
  // A valid report must contain the mandated first heading. Empty or
  // narration-only output is a FAILURE — don't let the caller save a 0-byte or
  // narration-only file as if it succeeded.
  if (!/^#{1,3}\s*크래시\s*원인/m.test(report)) {
    throw new Error(emptyReportHint(backend, project.repoPath));
  }
  return report;
}
