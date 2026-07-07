#!/usr/bin/env node
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { loadConfig, resolveProject, listProjects } from "./config.js";
import {
  diagnose,
  buildPrompt,
  installCrashlyticsMcp,
  removeCrashlyticsMcp,
} from "./agent.js";
import { Backend, BACKENDS, Config, DEFAULT_BACKEND, ResolvedProject } from "./types.js";
import {
  withCrashlyticsMcp,
  resolveAppId,
  fetchTopIssues,
  IssueSummary,
  ErrorTypeFilter,
} from "./crashlytics.js";

const program = new Command();

program
  .name("crashlytics-doctor")
  .description("Read-only crash triage across multiple mobile projects.")
  .version("0.1.0");

/** Map friendly --type values to the MCP's error-type enum. */
const TYPE_MAP: Record<string, ErrorTypeFilter> = {
  fatal: "FATAL",
  crash: "FATAL",
  nonfatal: "NON_FATAL",
  exception: "NON_FATAL",
  anr: "ANR",
};
function parseTypes(s?: string): ErrorTypeFilter[] {
  if (!s) return ["FATAL"];
  return s.split(",").map((t) => {
    const v = TYPE_MAP[t.trim().toLowerCase()];
    if (!v) throw new Error(`Unknown --type "${t}". Use fatal, nonfatal, or anr.`);
    return v;
  });
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** Local date as YYYY-MM-DD (for report filenames). */
function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Pull the crashing source file's basename (no extension) out of a report, for a
 * human-readable filename. Looks in the "## 근거 (파일:라인)" section first — that's
 * where the prompt tells the agent to cite `file:line` — and grabs the first
 * source file it finds (ios/android extensions). Returns null if none is found,
 * so the caller can fall back to the issue id.
 */
function crashFileSlug(report: string): string | null {
  const evidence = report.split(/^#{1,3}\s*근거/m)[1] ?? report;
  const m = evidence.match(
    /([\w./+\- ]+\.(?:swift|m|mm|h|kt|java|c|cc|cpp))(?::\d+)?/i
  );
  if (!m) return null;
  const base = m[1].trim().split("/").pop()!.replace(/\.[^.]+$/, "");
  const slug = base.replace(/[^\w.\-]/g, "");
  return slug || null;
}

/**
 * Build the report path: `<project>-<YYYY-MM-DD>-<crashFile>.md`. Falls back to
 * the issue id when the crash file can't be extracted. On a name collision
 * (e.g. two crashes the same day in the same file), a short issue id is appended
 * so nothing is silently overwritten.
 */
function reportPath(
  outDir: string,
  projectId: string,
  issueId: string,
  report: string
): string {
  const slug = crashFileSlug(report);
  const base = `${projectId}-${today()}-${slug ?? issueId}`;
  const file = join(outDir, `${base}.md`);
  // Only the crash-file form can collide; the issue-id fallback is already unique.
  if (slug && existsSync(file)) {
    return join(outDir, `${base}-${issueId.slice(0, 8)}.md`);
  }
  return file;
}

/** Resolve which project ids a command targets: a single id, or all with --all. */
function selectProjectIds(projectId: string | undefined, all?: boolean): string[] {
  if (all) {
    if (projectId) throw new Error("Pass either <project> or --all, not both.");
    const ids = listProjects();
    if (ids.length === 0) throw new Error("No projects registered in projects.yaml.");
    return ids;
  }
  if (!projectId) {
    throw new Error(
      `Missing <project>. Pass a project id (${listProjects().join(", ")}) or --all.`
    );
  }
  return [projectId];
}

function printIssuesTable(header: string, issues: IssueSummary[]): void {
  console.error(`\n${header}\n`);
  if (issues.length === 0) {
    console.error("  (no issues found)");
    return;
  }
  console.log(
    "  #  EVENTS  USERS  VERSION      TYPE             ISSUE ID                          TITLE"
  );
  issues.forEach((it, i) => {
    const row = [
      String(i + 1).padStart(2),
      String(it.eventsCount).padEnd(6),
      String(it.impactedUsersCount).padEnd(5),
      truncate(it.lastSeenVersion ?? "-", 11).padEnd(11),
      truncate(it.subtitle || it.errorType, 15).padEnd(15),
      it.issueId.padEnd(32),
      truncate(it.title, 48),
    ];
    console.log("  " + row.join("  "));
  });
}

program
  .command("list")
  .description("List registered projects")
  .action(() => {
    const config = loadConfig();
    for (const [id, p] of Object.entries(config.projects)) {
      console.log(`  ${id.padEnd(24)} [${p.platform}]  ${p.firebaseProject}`);
    }
  });

interface IssuesOpts {
  top: string;
  type: string;
  days?: string;
  json?: boolean;
  all?: boolean;
}

async function fetchProjectIssues(
  projectId: string,
  opts: { count: number; errorTypes: ErrorTypeFilter[]; days?: number }
): Promise<{ project: ResolvedProject; issues: IssueSummary[] }> {
  const project = resolveProject(projectId);
  const issues = await withCrashlyticsMcp(project, async (client) => {
    const appId = await resolveAppId(project, client);
    return fetchTopIssues(client, appId, opts);
  });
  return { project, issues };
}

program
  .command("issues")
  .description("List the top crash issues for a project (does not use agy quota)")
  .argument("[project]", `project id (${listProjects().join(", ")}) — omit with --all`)
  .option("-a, --all", "run for every registered project")
  .option("-n, --top <n>", "number of issues to show", "15")
  .option("-t, --type <types>", "fatal | nonfatal | anr (comma-separated)", "fatal")
  .option("-d, --days <n>", "look back this many days (1-90; default 7)")
  .option("--json", "print raw JSON instead of a table")
  .action(async (projectId: string | undefined, opts: IssuesOpts) => {
    const ids = selectProjectIds(projectId, opts.all);
    const count = Number(opts.top);
    const errorTypes = parseTypes(opts.type);
    const days = opts.days ? Number(opts.days) : undefined;

    const jsonOut: unknown[] = [];
    for (const id of ids) {
      try {
        const { project, issues } = await fetchProjectIssues(id, { count, errorTypes, days });
        if (opts.json) {
          jsonOut.push({ project: id, firebaseProject: project.firebaseProject, issues });
        } else {
          printIssuesTable(
            `▶ ${project.id} [${project.platform}] · ${project.firebaseProject} · top ${count} ${errorTypes.join("/")}`,
            issues
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (opts.json) jsonOut.push({ project: id, error: message });
        else console.error(`\n▶ ${id}\n  ✗ ${message}`);
      }
    }

    if (opts.json) {
      // single project (no --all) keeps the old shape: the bare issues array.
      const single = !opts.all && jsonOut.length === 1;
      const payload =
        single && jsonOut[0] && (jsonOut[0] as any).issues
          ? (jsonOut[0] as any).issues
          : jsonOut;
      console.log(JSON.stringify(payload, null, 2));
    } else if (!opts.json) {
      console.error(
        `\n  diagnose one:  crashlytics-doctor diagnose <project> <issue-id> --out ./reports`
      );
    }
  });

interface DiagnoseOpts {
  out?: string;
  top?: string;
  type?: string;
  backend?: string;
  model?: string;
  skipPermissions?: boolean;
  all?: boolean;
}

/** Resolve the backend: CLI --backend > config.backend > DEFAULT_BACKEND. */
function resolveBackend(opt: string | undefined, config: Config): Backend {
  const raw = opt ?? config.backend ?? DEFAULT_BACKEND;
  if (!BACKENDS.includes(raw as Backend)) {
    throw new Error(`Unknown --backend "${raw}". Use one of: ${BACKENDS.join(", ")}.`);
  }
  return raw as Backend;
}

/** Fetch (or take) the issue ids for one project and diagnose each with agy. */
async function diagnoseProject(
  projectId: string,
  issueId: string | undefined,
  opts: DiagnoseOpts,
  config: Config
): Promise<void> {
  const project = resolveProject(projectId);
  const backend = resolveBackend(opts.backend, config);
  // Model/extra-args config is per-backend; --model overrides either.
  const model =
    opts.model ?? (backend === "claude" ? config.claudeModel : config.agyModel);
  const extraArgs = backend === "claude" ? config.claudeExtraArgs : config.agyExtraArgs;

  let issueIds: string[];
  if (issueId) {
    issueIds = [issueId];
  } else {
    const count = opts.top ? Number(opts.top) : 1;
    const errorTypes = parseTypes(opts.type);
    console.error(
      `\n▶ ${project.id}: no issue id given — fetching top ${count} ${errorTypes.join("/")} crash(es)…`
    );
    const issues = await withCrashlyticsMcp(project, async (client) => {
      const appId = await resolveAppId(project, client);
      return fetchTopIssues(client, appId, { count, errorTypes });
    });
    if (issues.length === 0) {
      console.error(`  (${project.id}: no issues found — skipping)`);
      return;
    }
    issueIds = issues.map((i) => i.issueId);
    for (const i of issues) {
      console.error(`  · ${i.issueId}  ${i.subtitle}  ${truncate(i.title, 60)}`);
    }
  }

  for (const id of issueIds) {
    console.error(
      `\n▶ ${project.id} [${project.platform}] · issue ${id}` +
        `\n  backend:  ${backend}` +
        `\n  firebase: ${project.firebaseProject}` +
        `\n  repo:     ${project.repoPath}\n`
    );

    const report = await diagnose({
      project,
      issueId: id,
      backend,
      model,
      skipPermissions: opts.skipPermissions,
      extraArgs,
    });

    if (opts.out) {
      mkdirSync(opts.out, { recursive: true });
      const file = reportPath(opts.out, project.id, id, report);
      writeFileSync(file, report, "utf8");
      console.error(`\n✓ saved ${file}`);
    }
  }
}

program
  .command("diagnose")
  .argument("[project]", `project id (${listProjects().join(", ")}) — omit with --all`)
  .argument("[issueId]", "Crashlytics issue id (omit to auto-pick the top crash)")
  .option("-a, --all", "diagnose across every registered project (uses --top)")
  .option("-o, --out <dir>", "write reports to this dir as <project>-<issue>.md")
  .option("-n, --top <n>", "when no issueId is given, diagnose the top N crashes")
  .option("-t, --type <types>", "with --top: fatal | nonfatal | anr", "fatal")
  .option("-b, --backend <name>", `diagnosis backend: ${BACKENDS.join(" | ")} (default from projects.yaml, else ${DEFAULT_BACKEND})`)
  .option("-m, --model <name>", 'model override — agy model name, or a claude alias/id like "opus" (overrides projects.yaml)')
  .option(
    "--skip-permissions",
    "pass the backend's --dangerously-skip-permissions (only if approvals hang headless)"
  )
  .action(
    async (
      projectId: string | undefined,
      issueId: string | undefined,
      opts: DiagnoseOpts
    ) => {
      if (opts.all && issueId) {
        throw new Error("--all can't be combined with a specific issue id (use --top).");
      }
      const config = loadConfig();
      const ids = selectProjectIds(projectId, opts.all);

      for (const pid of ids) {
        try {
          await diagnoseProject(pid, issueId, opts, config);
        } catch (err) {
          // With --all, keep going so one broken project doesn't abort the rest.
          const message = err instanceof Error ? err.message : String(err);
          console.error(`\n✗ [${pid}] ${message}`);
          if (!opts.all) process.exitCode = 1;
        }
      }
    }
  );

program
  .command("prompt")
  .description("Print the diagnosis prompt for a project+issue (paste into interactive agy)")
  .argument("<project>", `project id (${listProjects().join(", ")})`)
  .argument("<issueId>", "Crashlytics issue id")
  .action((projectId: string, issueId: string) => {
    const project = resolveProject(projectId);
    console.log(buildPrompt(project, issueId));
  });

program
  .command("mcp-setup")
  .description(
    "Install the crashlytics MCP into agy's HOME config for interactive use " +
      "(the reliable fallback when headless print-mode drops output)"
  )
  .argument("[project]", `project id (${listProjects().join(", ")}) — omit with --teardown`)
  .option("--teardown", "remove the crashlytics entry instead of installing it")
  .action((projectId: string | undefined, opts: { teardown?: boolean }) => {
    if (opts.teardown) {
      const file = removeCrashlyticsMcp();
      console.error(
        file
          ? `✓ removed the crashlytics entry from ${file}`
          : "no HOME mcp_config.json found — nothing to remove"
      );
      return;
    }
    if (!projectId) {
      throw new Error("Missing <project>. Pass a project id to install, or --teardown to remove.");
    }
    const project = resolveProject(projectId);
    const file = installCrashlyticsMcp(project);
    console.error(
      `✓ installed crashlytics MCP → ${file}` +
        `\n  firebase: ${project.firebaseProject}` +
        `\n\nInteractive diagnosis:` +
        `\n  cd ${project.repoPath} && agy` +
        `\n  /mcp                       # confirm 'crashlytics' is connected` +
        `\n  # then paste the prompt printed by:` +
        `\n  npm run dev -- prompt ${project.id} <issueId>` +
        `\n\nWhen done:  npm run dev -- mcp-setup ${project.id} --teardown`
    );
  });

program.parseAsync().catch((err) => {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
