// The Compose parser of a Docker Compose application (DP-135) against Coolify's own PHP.
// fixtures/compose-applications/goldens.json is what coollabsio/coolify@91b7e3e does with each case: the file read
// by Application::loadComposeFile() and parsed (`load`), and read and parsed again as a deployment does, with its
// commit (`deploy`) — the application's Compose columns and domain, its environment variables, its volumes and file
// storages, and the volume warnings (emit.php, see the README there). The TypeScript parser, on an in-memory store,
// must arrive at the same rows and the same bytes.
//
// What PHP draws at random cannot be seeded there, so it is replayed here, as service-parser.test.ts does: the
// value of each generated magic variable is handed to the parser from the golden, after its shape is checked.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ApplicationComposeError,
  DEFAULT_APPLICATION_COMPOSE_SETTINGS,
  MemoryApplicationComposeStore,
  generatePreviewFqdnCompose,
  loadApplicationComposeFile,
  parseApplicationCompose,
  previewComposeVolumeNames,
  previewSharedNetworkHostnameWarnings,
  type ApplicationComposePreview,
  phpJsonDecodeArray,
  phpJsonEncodeArray,
  putComposeServiceDomain,
  rekeyComposeDomainsToServiceNames,
  getComposeServiceDomainString,
  type ApplicationComposeContext,
  type ApplicationComposeSnapshot,
} from "@deploy-core-worker/applications/compose-parser";
import { PhpArray, type PhpValue } from "@deploy-core-worker/compose/php";
import { dumpYaml } from "@deploy-core-worker/compose/yaml";
import { ComposeError } from "@deploy-core-worker/services/compose-helpers";
import { generateEnvValue } from "@deploy-core-worker/services/magic-values";
import { EnvFormatError } from "@deploy-core-worker/environment-variables/env-format";
import { RANDOM_SHAPES, source } from "./service-golden-rows";
import { productName } from "./product-name.js";

type Row = Record<string, unknown>;
interface State {
  application: Row;
  environment_variables: Row[];
  persistent_volumes: Row[];
  file_volumes: Row[];
  warnings: string[];
}
interface Variant {
  ip: string;
  wildcard_domain: string | null;
  proxy_type: string | null;
  generate_exact_labels: boolean;
  traefik_certificate_resolver: string | null;
  is_traffic_analytics_enabled: boolean;
  caddy_supports_log_append: boolean;
  is_log_drain_enabled: boolean;
  network: string;
  project: string;
  environment: string;
}
interface CaseInput {
  id: string;
  compose: string;
  application?: Row;
  settings?: Row;
  server?: string;
  variables?: Row[];
  fileStorages?: Row[];
  persistentStorages?: Row[];
  domains?: string | null;
  commit?: string;
  preview?: PreviewInput;
}
interface Golden {
  before: State;
  load: State | { thrown: string; state: State };
  deploy?: State | "same" | { thrown: string };
}

// Jest runs from tests/deploy-core-worker (its rootDir).
const dir = join(process.cwd(), "fixtures", "compose-applications");
const cases = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as { defaults: Required<Omit<CaseInput, "id" | "compose">> & { application: Row }; cases: CaseInput[] };
const goldens = JSON.parse(readFileSync(join(dir, "goldens.json"), "utf8")) as { fixture: { now: string; coolify_version: string; base_configuration_dir: string }; variants: Record<string, Variant>; cases: Record<string, Golden> };

const bool = (value: unknown): boolean => value === 1 || value === true || value === "1";
const flag = (value: boolean): number => (value ? 1 : 0);

const fromJson = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : null);
/** A column with Laravel's `array` cast, as it is stored: json_encode() of the value, or null. */
const asJson = (value: unknown): string | null => (value === null || value === undefined ? null : phpJsonEncodeArray(toPhpArray(value)));
function toPhpArray(value: unknown): PhpValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return PhpArray.list(value.map(toPhpArray));
  return PhpArray.from(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, toPhpArray(item)] as const));
}

/** The store for a case, from the rows PHP had before the file was loaded. */
function storeFor(input: CaseInput, before: State): MemoryApplicationComposeStore {
  const application = { ...cases.defaults.application, ...(input.application ?? {}) };
  const settings = { ...DEFAULT_APPLICATION_COMPOSE_SETTINGS, ...(input.settings ?? {}) } as ApplicationComposeSnapshot["settings"];
  const snapshot: ApplicationComposeSnapshot = {
    application: {
      id: 1,
      uuid: String(application.uuid),
      name: String(application.name),
      build_pack: String(application.build_pack),
      fqdn: (before.application.fqdn as string | null) ?? null,
      git_branch: (application.git_branch as string | null) ?? null,
      base_directory: (application.base_directory as string | null) ?? null,
      docker_compose_location: (application.docker_compose_location as string | null) ?? null,
      docker_compose_raw: (before.application.docker_compose_raw as string | null) ?? null,
      docker_compose: (before.application.docker_compose as string | null) ?? null,
      docker_compose_domains: (before.application.docker_compose_domains as string | null) ?? null,
      compose_parsing_version: String(application.compose_parsing_version),
      docker_compose_image_overrides: fromJson(before.application.docker_compose_image_overrides) as Record<string, unknown> | null,
      domain_port_overrides: fromJson(before.application.domain_port_overrides) as Record<string, number> | null,
      noindex_domains: fromJson(before.application.noindex_domains) as string[] | null,
    },
    settings,
    environmentVariables: before.environment_variables.map((row) => ({
      id: row.id as number,
      key: row.key as string,
      value: row.value as string | null,
      is_preview: bool(row.is_preview),
      is_required: bool(row.is_required),
      is_shared: bool(row.is_shared),
      is_literal: bool(row.is_literal),
      is_multiline: bool(row.is_multiline),
      is_runtime: bool(row.is_runtime),
      is_buildtime: bool(row.is_buildtime),
      is_shown_once: bool(row.is_shown_once),
      comment: row.comment as string | null,
      version: row.version as string,
      preserve_compose_null: bool(row.preserve_compose_null),
      order: row.order as number | null,
    })),
    persistentVolumes: before.persistent_volumes.map((row) => ({ id: row.id as number, name: row.name as string, mount_path: row.mount_path as string | null, host_path: row.host_path as string | null, ignores_compose_driver_options: bool(row.ignores_compose_driver_options) })),
    fileVolumes: before.file_volumes.map((row) => ({
      id: row.id as number,
      fs_path: row.fs_path as string | null,
      mount_path: row.mount_path as string | null,
      content: row.content as string | null,
      is_directory: bool(row.is_directory),
      is_host_file: bool(row.is_host_file),
      is_preview_suffix_enabled: bool(row.is_preview_suffix_enabled),
      variable_fs_path: row.variable_fs_path as string | null,
    })),
  };
  return new MemoryApplicationComposeStore(snapshot);
}

/** The store's rows in the shape of the golden. */
function asGolden(store: MemoryApplicationComposeStore, warnings: string[]): State {
  const rows = store.rows();
  return {
    application: {
      fqdn: rows.application.fqdn,
      docker_compose_raw: rows.application.docker_compose_raw,
      docker_compose: rows.application.docker_compose,
      docker_compose_domains: rows.application.docker_compose_domains,
      domain_port_overrides: asJson(rows.application.domain_port_overrides),
      noindex_domains: asJson(rows.application.noindex_domains),
      docker_compose_image_overrides: asJson(rows.application.docker_compose_image_overrides),
    },
    environment_variables: rows.environmentVariables.map((row) => ({
      id: row.id,
      key: row.key,
      value: row.value,
      is_preview: flag(row.is_preview),
      is_shown_once: flag(row.is_shown_once),
      is_multiline: flag(row.is_multiline),
      version: row.version,
      is_literal: flag(row.is_literal),
      order: row.order,
      is_required: flag(row.is_required),
      is_shared: flag(row.is_shared),
      is_runtime: flag(row.is_runtime),
      is_buildtime: flag(row.is_buildtime),
      comment: row.comment,
      preserve_compose_null: flag(row.preserve_compose_null),
    })),
    persistent_volumes: rows.persistentVolumes.map((row) => ({ id: row.id, name: row.name, mount_path: row.mount_path, host_path: row.host_path, ignores_compose_driver_options: flag(row.ignores_compose_driver_options) })),
    file_volumes: rows.fileVolumes.map((row) => ({
      id: row.id,
      fs_path: row.fs_path,
      mount_path: row.mount_path,
      content: row.content,
      is_directory: flag(row.is_directory),
      is_host_file: flag(row.is_host_file),
      is_preview_suffix_enabled: flag(row.is_preview_suffix_enabled),
      variable_fs_path: row.variable_fs_path,
    })),
    warnings,
  };
}

/** The first place two states differ, as a short text; null when they are equal. */
function difference(actual: State, expected: State): string | null {
  for (const section of ["environment_variables", "persistent_volumes", "file_volumes"] as const) {
    const a = actual[section];
    const e = expected[section];
    for (let index = 0; index < Math.max(a.length, e.length); index += 1) {
      const left = a[index];
      const right = e[index];
      if (!left || !right) return `${section}[${index}]: ${left ? "not in PHP" : "missing"} ${JSON.stringify((left ?? right)?.key ?? (left ?? right)?.name ?? (left ?? right)?.mount_path)}`;
      for (const column of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (JSON.stringify(left[column]) !== JSON.stringify(right[column])) return `${section}[${index}].${column} (${String(right.key ?? right.name ?? right.mount_path)}): ${JSON.stringify(left[column])} instead of ${JSON.stringify(right[column])}`;
      }
    }
  }
  for (const column of new Set([...Object.keys(actual.application), ...Object.keys(expected.application)])) {
    const left = actual.application[column];
    const right = expected.application[column];
    if (left === right) continue;
    if (typeof left === "string" && typeof right === "string") {
      const a = left.split("\n");
      const e = right.split("\n");
      const line = a.findIndex((text, index) => text !== e[index]);
      const at = line === -1 ? Math.min(a.length, e.length) : line;
      return `application.${column} line ${at + 1}: ${JSON.stringify(a[at])} instead of ${JSON.stringify(e[at])}`;
    }
    return `application.${column}: ${JSON.stringify(left)} instead of ${JSON.stringify(right)}`;
  }
  if (JSON.stringify(actual.warnings) !== JSON.stringify(expected.warnings)) return `warnings: ${JSON.stringify(actual.warnings)} instead of ${JSON.stringify(expected.warnings)}`;
  return null;
}

function contextFor(variant: Variant, golden: State, shapeErrors: string[]): ApplicationComposeContext {
  const values = new Map(golden.environment_variables.filter((row) => !bool(row.is_preview)).map((row) => [row.key as string, row.value as string | null]));
  return {
    server: {
      ip: variant.ip,
      wildcardDomain: variant.wildcard_domain,
      proxyType: variant.proxy_type,
      generateExactLabels: variant.generate_exact_labels,
      traefikCertificateResolver: variant.traefik_certificate_resolver,
      isTrafficAnalyticsEnabled: variant.is_traffic_analytics_enabled,
      caddySupportsLogAppend: variant.caddy_supports_log_append,
      logDrainConfiguration: null,
    },
    destinationNetwork: variant.network,
    projectName: variant.project,
    environmentName: variant.environment,
    now: new Date(goldens.fixture.now),
    magicValue: (command, key, signingKey) => {
      const shape = RANDOM_SHAPES[command];
      if (!shape) return generateEnvValue(command, source, signingKey);
      const own = generateEnvValue(command, source, signingKey) ?? "";
      const replayed = values.get(key) ?? own;
      if (!shape.test(own)) shapeErrors.push(`${key}: the port generated ${JSON.stringify(own)}`);
      if (!shape.test(replayed)) shapeErrors.push(`${key}: PHP generated ${JSON.stringify(replayed)}`);
      return replayed;
    },
  };
}

/** An exception as the emitter prints it: "<PHP class>: <message>", with Freeploy's name where Coolify's is in prose. */
function thrownText(error: unknown): string {
  if (error instanceof ApplicationComposeError) return `${error.phpClass}: ${error.message}`;
  if (error instanceof ComposeError) return `Exception: ${error.message}`;
  if (error instanceof EnvFormatError) return `InvalidArgumentException: ${error.message}`;
  return `threw ${String(error)}`;
}

const freeploy = (text: string): string => text.replaceAll("so Coolify did not load it", "so Freeploy did not load it");

describe("the Compose parser of an application against Coolify's applicationParser", () => {
  it("has a golden for every case, from Coolify 4.7.6", () => {
    expect(goldens.fixture.coolify_version).toBe("4.7.6");
    expect(goldens.fixture.base_configuration_dir).toBe("/data/coolify");
    expect(Object.keys(goldens.cases).sort()).toEqual(cases.cases.map((input) => input.id).sort());
  });

  it.each(cases.cases.map((input) => [input.id, input] as const))("%s: loads and parses with PHP's rows and PHP's bytes", (_id, input) => {
    const golden = goldens.cases[input.id];
    if (!golden) throw new Error("no golden");
    const variant = goldens.variants[input.server ?? cases.defaults.server];
    if (!variant) throw new Error("no variant");
    const shapeErrors: string[] = [];
    const store = storeFor(input, golden.before);
    expect(difference(asGolden(store, []), golden.before)).toBeNull();

    // load
    if ("thrown" in golden.load) {
      let thrown = "nothing thrown";
      try {
        loadApplicationComposeFile(store, contextFor(variant, golden.load.state, shapeErrors), input.compose);
      } catch (error) {
        thrown = thrownText(error);
      }
      // Symfony's and the port's YAML parser explain a syntax error in their own words: only that it is one is compared.
      const yamlError = "Invalid YAML format: ";
      if (golden.load.thrown.includes(yamlError)) expect(thrown.slice(0, thrown.indexOf(yamlError) + yamlError.length)).toBe(freeploy(golden.load.thrown.slice(0, golden.load.thrown.indexOf(yamlError) + yamlError.length)));
      else expect(thrown).toBe(freeploy(golden.load.thrown));
      expect(difference(asGolden(store, golden.load.state.warnings), golden.load.state)).toBeNull();
      return;
    }
    const loaded = loadApplicationComposeFile(store, contextFor(variant, golden.load, shapeErrors), input.compose);
    expect(difference(asGolden(store, loaded.warnings), productName(golden.load))).toBeNull();

    // deploy: loaded once more, then parsed with the deployment's commit
    const expected = golden.deploy === "same" ? golden.load : golden.deploy;
    if (!expected || "thrown" in expected) throw new Error(`no deploy state: ${JSON.stringify(expected)}`);
    loadApplicationComposeFile(store, contextFor(variant, expected, shapeErrors), input.compose);
    const deployed = parseApplicationCompose(store, contextFor(variant, expected, shapeErrors), { commit: input.commit ?? cases.defaults.commit });
    expect(difference(asGolden(store, deployed.warnings), productName(expected))).toBeNull();
    expect(shapeErrors).toEqual([]);

    // DP-149: the preview of the case, after the deployment.
    if (input.preview) previewSteps(input, golden, variant, store);
  });
});

interface PreviewInput {
  pull_request_id: number;
  fqdn?: string | null;
  docker_compose_domains?: string | null;
  domain_port_overrides?: Record<string, number> | null;
  keeps_production_values?: boolean;
  variables?: Row[];
  generateWithoutApplicationDomain?: boolean;
  keepExistingDomains?: boolean;
  compose?: string;
}
interface PreviewRow {
  fqdn: string | null;
  docker_compose_domains: string | null;
  domain_port_overrides: string | null;
}
interface PreviewGolden {
  before: { state: State; preview: PreviewRow };
  domains: { state: State; preview: PreviewRow };
  parse: { compose: string; state: State; preview: PreviewRow; shared_network_warnings: string[] };
  cleanup: { volumes: string[]; state: State };
}

const previewRowOf = (preview: ApplicationComposePreview): PreviewRow => ({ fqdn: preview.fqdn, docker_compose_domains: preview.docker_compose_domains, domain_port_overrides: asJson(preview.domain_port_overrides) });

/** The preview parse replays the generated values of the preview variables. */
function previewContextFor(variant: Variant, golden: State, shapeErrors: string[]): ApplicationComposeContext {
  return contextFor(variant, { ...golden, environment_variables: golden.environment_variables.filter((row) => bool(row.is_preview)).map((row) => ({ ...row, is_preview: 0 })) }, shapeErrors);
}

function previewSteps(input: CaseInput, caseGolden: Golden, variant: Variant, store: MemoryApplicationComposeStore): void {
  const previewInput = input.preview!;
  const golden = (caseGolden as Golden & { preview?: PreviewGolden }).preview;
  if (!golden) throw new Error("no preview golden");
  const shapeErrors: string[] = [];
  const settings = { ...DEFAULT_APPLICATION_COMPOSE_SETTINGS, ...(input.settings ?? {}) } as Row;
  const publicPullRequests = bool(settings.is_pr_deployments_public_enabled);

  // The preview variables of the case: a preview copy that exists is updated, else one is created.
  for (const variable of previewInput.variables ?? []) {
    const existing = store.environmentVariables().find((row) => row.is_preview && row.key === variable.key);
    if (existing) existing.value = variable.value as string;
    else
      store.createEnvironmentVariable({ key: String(variable.key), value: variable.value as string, is_preview: true, is_required: false, is_shared: false, is_literal: false, is_multiline: false, is_runtime: true, is_buildtime: true, is_shown_once: false, comment: null, version: golden.before.state.environment_variables.find((row) => row.key === variable.key)?.version as string, preserve_compose_null: false, order: null });
  }
  expect(difference(asGolden(store, []), golden.before.state)).toBeNull();
  const preview: ApplicationComposePreview = {
    pull_request_id: previewInput.pull_request_id,
    fqdn: previewInput.fqdn ?? null,
    docker_compose_domains: previewInput.docker_compose_domains ?? null,
    domain_port_overrides: previewInput.domain_port_overrides ?? null,
    keeps_production_values: Boolean(previewInput.keeps_production_values),
  };
  expect(previewRowOf(preview)).toEqual(golden.before.preview);

  // generate_preview_fqdn_compose()
  const domains = generatePreviewFqdnCompose(store, previewContextFor(variant, golden.domains.state, shapeErrors), preview, {
    publicPullRequests,
    previewUrlTemplate: null,
    generateWithoutApplicationDomain: Boolean(previewInput.generateWithoutApplicationDomain),
    keepExistingDomains: Boolean(previewInput.keepExistingDomains),
  });
  Object.assign(preview, domains);
  expect(previewRowOf(preview)).toEqual(golden.domains.preview);
  expect(difference(asGolden(store, golden.domains.state.warnings), golden.domains.state)).toBeNull();

  // The deployment's pull request parse, with the file of the pull request when the case gives one.
  const raw = store.application.docker_compose_raw;
  if (previewInput.compose !== undefined) store.application.docker_compose_raw = previewInput.compose;
  const parsed = parseApplicationCompose(store, previewContextFor(variant, golden.parse.state, shapeErrors), {
    pullRequestId: preview.pull_request_id,
    preview,
    publicPullRequests,
    usesPullRequestComposeFile: previewInput.compose !== undefined,
    previewUrlTemplate: null,
    commit: input.commit ?? cases.defaults.commit,
  });
  const warnings = previewSharedNetworkHostnameWarnings(store.application, store.settings, store.environmentVariables().filter((row) => row.is_preview));
  if (previewInput.compose !== undefined) store.application.docker_compose_raw = raw;
  const yaml = dumpYaml(parsed.compose, 10, 2);
  if (yaml !== golden.parse.compose) {
    const a = yaml.split("\n");
    const e = golden.parse.compose.split("\n");
    const line = a.findIndex((text, index) => text !== e[index]);
    throw new Error(`the preview's Compose file, line ${line + 1}: ${JSON.stringify(a[line])} instead of ${JSON.stringify(e[line])}`);
  }
  expect(difference(asGolden(store, parsed.warnings), golden.parse.state)).toBeNull();
  expect(previewRowOf(preview)).toEqual(golden.parse.preview);
  expect(warnings).toEqual(golden.parse.shared_network_warnings);

  // The preview cleanup's volumes.
  expect(previewComposeVolumeNames(store, previewContextFor(variant, golden.cleanup.state, shapeErrors), preview.pull_request_id, { pullRequestPreview: preview, publicPullRequests })).toEqual(golden.cleanup.volumes);
  expect(difference(asGolden(store, golden.cleanup.state.warnings), golden.cleanup.state)).toBeNull();
  expect(shapeErrors).toEqual([]);
}

describe("docker_compose_domains", () => {
  it("decodes and encodes as PHP's json_decode and json_encode do", () => {
    const decoded = phpJsonDecodeArray('{"web":{"domain":"https://a.example.com/x","redirect":"www"},"é":{"domain":""}}');
    expect(phpJsonEncodeArray(decoded)).toBe('{"web":{"domain":"https:\\/\\/a.example.com\\/x","redirect":"www"},"\\u00e9":{"domain":""}}');
    expect(phpJsonDecodeArray("not json").size).toBe(0);
    expect(phpJsonDecodeArray(null).size).toBe(0);
  });

  it("reads a service's domain from its own key first, then from a filled legacy twin", () => {
    const domains = phpJsonDecodeArray('{"my_app":{"domain":"https://legacy.example.com"},"my-app":{"domain":""}}');
    expect(getComposeServiceDomainString(domains, "my-app")).toBe("https://legacy.example.com");
    expect(getComposeServiceDomainString(domains, "other")).toBeNull();
  });

  it("puts a domain under the Compose name and merges the twins into it", () => {
    const domains = phpJsonDecodeArray('{"my_app":{"domain":"https://old.example.com","redirect":"www"}}');
    expect(phpJsonEncodeArray(putComposeServiceDomain(domains, "my-app", "https://new.example.com", ["my-app"]))).toBe('{"my-app":{"domain":"https:\\/\\/new.example.com","redirect":"www"}}');
    expect(phpJsonEncodeArray(rekeyComposeDomainsToServiceNames(phpJsonDecodeArray('{"my_app":{"domain":"https://a.example.com"},"my-app":{"domain":""}}'), ["my-app"]))).toBe('{"my-app":{"domain":"https:\\/\\/a.example.com"}}');
  });

  it("parses a pull request into its own project: suffixed names, the preview network, and docker_compose left alone", () => {
    const store = new MemoryApplicationComposeStore({
      application: { id: 1, uuid: "app1", name: "a", build_pack: "dockercompose", fqdn: null, git_branch: "main", base_directory: "/", docker_compose_location: "/docker-compose.yaml", docker_compose_raw: "services:\n  a:\n    image: nginx\n", docker_compose: "stored", docker_compose_domains: null, compose_parsing_version: "5", docker_compose_image_overrides: null, domain_port_overrides: null, noindex_domains: null },
      settings: DEFAULT_APPLICATION_COMPOSE_SETTINGS,
      environmentVariables: [],
      persistentVolumes: [],
      fileVolumes: [],
    });
    const variant = goldens.variants.default;
    if (!variant) throw new Error("no default variant");
    const parsed = parseApplicationCompose(store, contextFor(variant, { application: {}, environment_variables: [], persistent_volumes: [], file_volumes: [], warnings: [] }, []), { pullRequestId: 3 });
    expect(dataGetName(parsed.compose)).toBe("a-app1-pr-3");
    expect(store.application.docker_compose).toBe("stored");
  });
});

const dataGetName = (compose: PhpArray): unknown => ((compose.get("services") as PhpArray).get("a") as PhpArray).get("container_name");
