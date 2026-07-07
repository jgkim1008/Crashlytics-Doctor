import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ResolvedProject, Platform } from "./types.js";

/**
 * Direct Crashlytics MCP client (backend-agnostic).
 *
 * This talks to the Firebase Crashlytics MCP server ourselves over stdio
 * (newline-delimited JSON-RPC) instead of going through the agy agent. That
 * keeps issue *listing* deterministic and OFF the agy free-tier quota — only
 * the actual diagnosis (agent.ts) spends quota.
 *
 * Two quirks of `firebase-tools mcp` we handle here:
 *  - It has NO `--project` flag (that arg throws). The active project is set
 *    only via a `.firebaserc` in the `--dir` directory. We create a throwaway
 *    temp dir with one, so the target repo is never touched.
 *  - Every crashlytics tool requires an `appId` (Firebase App Id), NOT the
 *    project id. We resolve it via `firebase_list_apps` (or a pinned
 *    `appId` in projects.yaml).
 */

export type ErrorTypeFilter = "FATAL" | "NON_FATAL" | "ANR";

export interface IssueSummary {
  issueId: string;
  title: string;
  subtitle: string; // e.g. EXC_BREAKPOINT
  errorType: string; // FATAL / NON_FATAL / ANR
  eventsCount: number;
  impactedUsersCount: number;
  firstSeenVersion?: string;
  lastSeenVersion?: string;
  state?: string;
  uri?: string;
}

/** platform → the `platform` value firebase_list_apps reports. */
const PLATFORM_APP_KIND: Record<Platform, string> = {
  ios: "IOS",
  android: "ANDROID",
};

export interface McpClient {
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
}

/**
 * Spawn the Crashlytics MCP server, run `fn` with a connected client, then
 * shut the server down and remove the throwaway project dir.
 */
export async function withCrashlyticsMcp<T>(
  project: ResolvedProject,
  fn: (client: McpClient) => Promise<T>
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "crashlytics-doctor-mcp-"));
  writeFileSync(
    join(dir, ".firebaserc"),
    JSON.stringify({ projects: { default: project.firebaseProject } })
  );

  const env = { ...process.env };
  if (project.serviceAccountKey) {
    env.GOOGLE_APPLICATION_CREDENTIALS = project.serviceAccountKey;
  }

  const child = spawn(
    "npx",
    ["-y", "firebase-tools@latest", "mcp", "--only", "crashlytics,core", "--dir", dir],
    { stdio: ["pipe", "pipe", "inherit"], env }
  );

  const pending = new Map<number, (msg: any) => void>();
  let buf = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // non-JSON startup noise
      }
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)!(msg);
        pending.delete(msg.id);
      }
    }
  });

  child.on("error", (err) => {
    const e = err as NodeJS.ErrnoException;
    const wrapped =
      e.code === "ENOENT"
        ? new Error("`npx` not found — install Node.js/npm to use the crashlytics MCP client.")
        : err;
    for (const res of pending.values()) res({ error: { message: wrapped.message } });
    pending.clear();
  });

  let id = 0;
  const rpc = (method: string, params?: unknown, timeoutMs = 90000) =>
    new Promise<any>((resolve, reject) => {
      const myId = ++id;
      const timer = setTimeout(() => {
        pending.delete(myId);
        reject(new Error(`crashlytics MCP call '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(myId, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message ?? "MCP error"));
        else resolve(msg.result);
      });
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
    });
  const notify = (method: string, params?: unknown) =>
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");

  const client: McpClient = {
    async callTool(name, args) {
      const result = await rpc("tools/call", { name, arguments: args });
      const text = (result?.content ?? [])
        .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
        .join("\n");
      if (result?.isError) {
        throw new Error(`crashlytics tool '${name}' failed:\n${text}`);
      }
      return text;
    },
  };

  try {
    await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "crashlytics-doctor", version: "0.1.0" },
    });
    notify("notifications/initialized", {});
    return await fn(client);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Resolve the Firebase App Id for the project's platform (pinned or discovered). */
export async function resolveAppId(
  project: ResolvedProject,
  client: McpClient
): Promise<string> {
  if (project.appId) return project.appId;

  const text = await client.callTool("firebase_list_apps", {});
  let apps: unknown;
  try {
    apps = parseYaml(text);
  } catch {
    apps = null;
  }
  const list = Array.isArray(apps) ? (apps as any[]) : [];
  const want = PLATFORM_APP_KIND[project.platform];
  const matches = list.filter(
    (a) => String(a?.platform).toUpperCase() === want && a?.appId
  );

  if (matches.length === 0) {
    throw new Error(
      `No ${project.platform} app found in Firebase project "${project.firebaseProject}". ` +
        `Pin an explicit appId in projects.yaml for "${project.id}".`
    );
  }
  if (matches.length > 1) {
    const ids = matches.map((a) => a.appId).join(", ");
    throw new Error(
      `Multiple ${project.platform} apps found (${ids}). ` +
        `Pin one with appId in projects.yaml for "${project.id}".`
    );
  }
  return matches[0].appId;
}

/** Fetch the top crash issues for an app, ranked by event count. */
export async function fetchTopIssues(
  client: McpClient,
  appId: string,
  opts: { count: number; errorTypes: ErrorTypeFilter[]; days?: number }
): Promise<IssueSummary[]> {
  const filter: Record<string, unknown> = {};
  if (opts.errorTypes.length) filter.issueErrorTypes = opts.errorTypes;
  if (opts.days && opts.days > 0) {
    const end = new Date();
    const start = new Date(end.getTime() - opts.days * 86_400_000);
    filter.intervalStartTime = start.toISOString();
    filter.intervalEndTime = end.toISOString();
  }

  const text = await client.callTool("crashlytics_get_report", {
    appId,
    report: "topIssues",
    pageSize: opts.count,
    ...(Object.keys(filter).length ? { filter } : {}),
  });

  // The report comes back as YAML; `groups` is a block-scalar string of YAML.
  const outer = parseYaml(text) as any;
  const groupsRaw = outer?.groups;
  const groups =
    typeof groupsRaw === "string" ? parseYaml(groupsRaw) : groupsRaw;
  const arr = Array.isArray(groups) ? (groups as any[]) : [];

  return arr
    .map((g): IssueSummary => {
      const issue = g?.issue ?? {};
      const metrics = Array.isArray(g?.metrics) ? g.metrics : [];
      const eventsCount = metrics.reduce(
        (s: number, m: any) => s + Number(m?.eventsCount ?? 0),
        0
      );
      // impacted users can't be summed across buckets; take the largest window.
      const impactedUsersCount = metrics.reduce(
        (s: number, m: any) => Math.max(s, Number(m?.impactedUsersCount ?? 0)),
        0
      );
      return {
        issueId: issue.id,
        title: issue.title ?? "",
        subtitle: issue.subtitle ?? "",
        errorType: issue.errorType ?? "",
        eventsCount,
        impactedUsersCount,
        firstSeenVersion: issue.firstSeenVersion,
        lastSeenVersion: issue.lastSeenVersion,
        state: issue.state,
        uri: issue.uri,
      };
    })
    .filter((i) => i.issueId);
}
