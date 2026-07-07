/**
 * Platform is a FIRST-CLASS concept. Adding AOS (or backend) later means:
 *   1. add the enum value here,
 *   2. drop a `contexts/_android-common.md` file,
 *   3. register a project with `platform: android` in projects.yaml.
 * No branching logic in the CLI should switch on platform — the platform only
 * decides which shared context file gets layered in (see config.ts).
 */
export type Platform = "ios" | "android"; // extend: | "backend"

/**
 * Diagnosis backend (the agent runtime that drives exploration + root-cause).
 * Only `src/agent.ts` is backend-specific; everything else is engine-agnostic.
 *  - "agy":    Antigravity CLI — free Google-account login, zero-billing.
 *  - "claude": Claude Code CLI (`claude -p`) — runs on the user's Claude plan.
 */
export type Backend = "agy" | "claude";
export const BACKENDS: Backend[] = ["agy", "claude"];
export const DEFAULT_BACKEND: Backend = "agy";

/** Convention: each platform has one shared "common heuristics" context file. */
export const PLATFORM_COMMON_CONTEXT: Record<Platform, string> = {
  ios: "_ios-common.md",
  android: "_android-common.md", // create this file when you onboard AOS
};

export interface ProjectConfig {
  /** Firebase project id passed to the Crashlytics MCP via --project. */
  firebaseProject: string;
  /** Local path to the (read-only) cloned repo the Agent will explore. */
  repoPath: string;
  /** Platform selects the shared common context automatically. */
  platform: Platform;
  /**
   * Extra project-specific context files (repo structure, architecture quirks).
   * The platform-common file is prepended automatically — do NOT list it here.
   */
  context?: string[];
  /** Optional per-project service account key path (if not using `firebase login`). */
  serviceAccountKey?: string;
  /**
   * Optional Firebase App Id (e.g. 1:123:ios:abc). Only needed for issue
   * listing (`issues` / `diagnose --top`) and only if the project has more
   * than one app of its platform — otherwise it is auto-discovered.
   */
  appId?: string;
}

export interface Config {
  /** Default diagnosis backend when neither --backend nor a project overrides. */
  backend?: Backend;
  /**
   * agy model for headless (`-p`) diagnosis runs, e.g. "Claude Sonnet 4.6
   * (Thinking)". Without it agy defaults to Gemini Flash — if that model's
   * quota is exhausted the run silently produces no output. Run `agy models`
   * to list available names. CLI `--model` overrides this. (backend: agy)
   */
  agyModel?: string;
  /** Extra raw args appended to every agy invocation (escape hatch). */
  agyExtraArgs?: string[];
  /**
   * Model for `claude -p` diagnosis runs — an alias ("opus", "sonnet") or a
   * full model id (e.g. "claude-opus-4-8"). Omit to use claude's default.
   * CLI `--model` overrides this. (backend: claude)
   */
  claudeModel?: string;
  /** Extra raw args appended to every claude invocation (escape hatch). */
  claudeExtraArgs?: string[];
  projects: Record<string, ProjectConfig>;
}

/** Fully-resolved project ready to run (paths absolute, contexts merged). */
export interface ResolvedProject extends ProjectConfig {
  id: string;
  /** Absolute paths to every context file, common-first. */
  resolvedContextFiles: string[];
}
