import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  Config,
  ResolvedProject,
  PLATFORM_COMMON_CONTEXT,
  Platform,
} from "./types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Repo root (dist/ or src/ is one level down). */
const ROOT = resolve(__dirname, "..");
const CONFIG_PATH = join(ROOT, "config", "projects.yaml");
const CONTEXTS_DIR = join(ROOT, "contexts");

/** Expand a leading ~ and resolve relative paths against the tool root. */
function expandPath(p: string): string {
  if (p.startsWith("~")) return join(homedir(), p.slice(1));
  return isAbsolute(p) ? p : resolve(ROOT, p);
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`Config not found at ${CONFIG_PATH}`);
  }
  const raw = parse(readFileSync(CONFIG_PATH, "utf8")) as Config;
  if (!raw?.projects || Object.keys(raw.projects).length === 0) {
    throw new Error("No projects defined in projects.yaml");
  }
  return raw;
}

export function listProjects(): string[] {
  return Object.keys(loadConfig().projects);
}

export function resolveProject(id: string): ResolvedProject {
  const config = loadConfig();
  const project = config.projects[id];
  if (!project) {
    const available = Object.keys(config.projects).join(", ");
    throw new Error(`Unknown project "${id}". Available: ${available}`);
  }

  const platform = project.platform as Platform;
  const commonFile = PLATFORM_COMMON_CONTEXT[platform];
  if (!commonFile) {
    throw new Error(
      `No common context registered for platform "${platform}". ` +
        `Add it to PLATFORM_COMMON_CONTEXT in types.ts.`
    );
  }

  // Layer: platform-common first, then project-specific overrides/additions.
  const contextNames = [commonFile, ...(project.context ?? [])];
  const resolvedContextFiles = contextNames.map((name) => {
    const p = join(CONTEXTS_DIR, name);
    if (!existsSync(p)) {
      throw new Error(`Context file missing: ${p}`);
    }
    return p;
  });

  const repoPath = expandPath(project.repoPath);
  if (!existsSync(repoPath)) {
    throw new Error(
      `repoPath for "${id}" does not exist: ${repoPath}\n` +
        `Clone the repo locally or fix the path in projects.yaml.`
    );
  }

  return {
    ...project,
    id,
    repoPath,
    resolvedContextFiles,
    serviceAccountKey: project.serviceAccountKey
      ? expandPath(project.serviceAccountKey)
      : undefined,
  };
}

/** Merge all context files into one system-prompt string, common-first. */
export function buildContext(project: ResolvedProject): string {
  return project.resolvedContextFiles
    .map((f) => readFileSync(f, "utf8"))
    .join("\n\n---\n\n");
}
