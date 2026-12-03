// The deployment goldens (DP-56, DP-61): fixtures/deployments/cases.json and what Coolify's own PHP
// (coollabsio/coolify@91b7e3e, fixtures/deployments/emit.php) made of each case, read once for the
// deployments*.test.ts files. See the README in that folder.
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Jest runs from tests/deploy-core-worker (its rootDir).
const dir = join(process.cwd(), "fixtures", "deployments");

export type Json = Record<string, unknown>;

export interface Response {
  match: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
  sequence?: Array<Omit<Response, "match" | "sequence">>;
}

export interface RunCase {
  id: string;
  about: string;
  team: Json;
  server: Json;
  serverSettings: Json;
  destination: Json;
  project: Json;
  environment: Json;
  application: Json;
  settings: Json;
  variables: Json[];
  sharedVariables: Json[];
  persistentStorages: Json[];
  fileStorages: Json[];
  deployment: Json & { deployment_uuid: string };
  responses: Response[];
  earlierDeployments?: Json[];
  cancelOn?: string;
  /** What the user changed since the last deployment: applied after the earlier deployments were stored. */
  changedSince?: { application?: Json; settings?: Json };
  /** DP-72: the application's private GitHub App (its row and its private key), what GitHub answers, a deploy key. */
  githubApp?: Json & { privateKey: string };
  github?: Array<{ match: string; status?: number; body?: unknown }>;
  deployKey?: string;
  /** DP-176: the application's GitLab or Gitea App (its `kind`, its row, its own SSH key). */
  oauthApp?: Json & { kind: string; privateKey?: string };
  /** DP-143: a pull request's deployment: its preview (ApplicationPreview) and the values of its preview variables. */
  preview?: Json & { pull_request_id: number };
  previewVariables?: Json[];
  /** DP-156: the team's build servers (name, ip, user, and `settings` that differ from a usable build server's). */
  buildServers?: Array<Json & { name: string; settings?: Json }>;
  /** DP-207: the application's additional servers (name, ip, user, proxy, `settings`, and their network's `destination`). */
  additionalServers?: Array<Json & { name: string; ip: string; settings?: Json; destination?: Json }>;
  /** DP-230: other applications of the team the emitter makes (name, build pack, Docker image name). */
  otherApplications?: Array<Json & { name: string; build_pack: string; docker_registry_image_name?: string | null }>;
  /** DP-219: image scanning — the scan rules by level, the application's stored scans, start pins, the "Deploy anyway" user. */
  imageScan?: { policies?: Record<string, Json>; scans?: Json[]; startPins?: Array<{ ref: string; digest: string }>; bypassedBy?: string };
}

export interface FunctionCase {
  id: string;
  fn: string;
  args: unknown[];
}

export interface GoldenProcess {
  script: string;
  /** DP-156: the build server it ran on, by name; absent: the deployment's server. */
  server?: string;
  input?: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}

export interface GoldenLog {
  output: string;
  command?: string;
  type?: string;
  hidden?: boolean;
  batch?: number;
}

/** A variable row as the emitter read it. */
export interface GoldenVariable {
  id: number;
  key: string;
  value: string | null;
  is_literal: boolean;
  is_multiline: boolean;
  is_runtime: boolean;
  is_buildtime: boolean;
}

export interface GoldenRun {
  /** DP-143: the preview before and after the job, its variables, and the pull request updates the job dispatched. */
  preview?: { before: Json; after: { fqdn: string | null; domain_port_overrides: string | null; status: string; docker_compose_domains?: string | null }; variables: GoldenVariable[]; pullRequestUpdates: string[] };
  /** DP-72, a private Git source's runs: what the job asked of GitHub, and the repository id it stored. */
  github?: Array<{ method: string; url: string }>;
  repository_project_id?: number | null;
  /** DP-176: the GitLab or Gitea App's access token after the job (a refresh stores a new one). */
  oauthAccessToken?: string | null;
  result: { status: string; message: string; deployment_uuid?: string } | null;
  thrown: string | null;
  processes: GoldenProcess[];
  deployment: {
    status: string;
    logs: GoldenLog[] | null;
    finished_at: string | null;
    deploy_started_at: string | null;
    build_server_id: number | null;
    commit: string;
    commit_message: string | null;
    deployment_url: string;
    application_name: string;
    server_name: string;
    force_rebuild: boolean;
    restart_only: boolean;
    rollback: boolean;
  } | null;
  application: { status: string; custom_labels: string | null; restart_count: number; last_restart_at: string | null; last_restart_type: string | null; restart_limit_reached: boolean };
  /** What a build reads (the rows before the job ran) and what it leaves on the application. */
  build: {
    configurationDiff: { legacyFallback: boolean; requiresBuild: boolean };
    row: Json;
    variables: Array<{ id: number; key: string; value: string | null; is_literal: boolean; is_multiline: boolean; is_runtime: boolean; is_buildtime: boolean }>;
    health_check_enabled: boolean;
    health_check_interval: number;
    health_check_timeout: number;
    health_check_retries: number;
    health_check_start_period: number;
    custom_healthcheck_found: boolean;
    git_ssh_known_hosts: string | null;
    createdVariables: Array<{ key: string; value: string | null; is_preview: boolean }>;
  };
  otherDeployments: Array<{ deployment_uuid: string; status: string }>;
  sleeps: number[];
  notifications: string[];
  jobs: string[];
  /** DP-207: the deployments the main one queued for its additional servers, and base_url(). */
  children?: GoldenChild[];
  baseUrl?: string;
  /** DP-219: the gate's result on the deployment, the application's scans, the ids of the deployments, the scan jobs queued. */
  imageScan?: {
    scan_gate_result: Json | null;
    scans: Array<{ id: number; image_id: string; repo_digest: string | null; image_ref: string; deployment_queue_id: number | null; status: string; error_code: string | null; base_image_ref: string | null; builds_image: number | boolean; is_baseline: number | boolean }>;
    deploymentIds: Record<string, number>;
    scanJobs: Array<Json & { job: string }>;
    imageOverrides: string | null;
  };
}

/** DP-207: a deployment queued for an additional server, as it ended. */
export interface GoldenChild {
  deployment_uuid: string;
  server_id: number;
  server_name: string;
  destination_id: string;
  status: string;
  commit: string;
  rollback: boolean;
  docker_registry_image_tag: string | null;
  deployment_url: string;
  logs: GoldenLog[] | null;
  finished_at: string | null;
}

export type GoldenFunction = { ok: true; value: unknown } | { ok: false; error: string };

interface CasesFile {
  defaults: Omit<RunCase, "id" | "about">;
  runs: Array<Partial<RunCase> & { id: string; about: string }>;
  functions: FunctionCase[];
}

const casesFile = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as CasesFile;
const goldensFile = JSON.parse(readFileSync(join(dir, "goldens.json"), "utf8")) as { now: string; strings: string[]; runs: Record<string, unknown>; functions: Record<string, unknown> };

/** A long string that occurs more than once is written once, in `strings` (emit.php). */
function resolved(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resolved);
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$string") return goldensFile.strings[(value as { $string: number }).$string];
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolved(v)]));
  }
  return value;
}

const isMap = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

/** emit.php's merged(): maps merge key by key, anything else (a list too) replaces. */
function merged(base: Json, over: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(over)) out[key] = isMap(value) && isMap(base[key]) ? merged(base[key], value) : value;
  return out;
}

/** The instant every golden run stands still at. */
export const GOLDEN_NOW = goldensFile.now;

export const runCases: RunCase[] = casesFile.runs.map((run) => {
  const full = merged(casesFile.defaults as unknown as Json, run as unknown as Json) as unknown as RunCase;
  // A case's responses are asked first; the defaults answer what it leaves.
  full.responses = [...(run.responses ?? []), ...casesFile.defaults.responses];
  return full;
});

export const functionCases: FunctionCase[] = casesFile.functions;

export const goldenRun = (id: string): GoldenRun => resolved(goldensFile.runs[id]) as GoldenRun;
export const goldenFunction = (id: string): GoldenFunction => resolved(goldensFile.functions[id]) as GoldenFunction;

/** The value Coolify returned for a function case; throws when PHP threw. */
export function goldenValue(id: string): unknown {
  const golden = goldenFunction(id);
  if (!golden.ok) throw new Error(`${id}: PHP threw ${golden.error}`);
  return golden.value;
}
