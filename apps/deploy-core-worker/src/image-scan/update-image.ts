// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/UpdateResourceImage.php (whole),
// app/Services/ImageScan/{ImageUpdateRefused,ComposeImageVariable}.php (valueFor) (Apache-2.0), modified.
//
// DP-238: switches a resource to a candidate image that fixes vulnerabilities — only a better candidate of the
// resource's current scan, never a major version. A newer tag of the same line changes the configuration: a Docker
// image app's tag then a deploy; a standalone database's `image` then a restart; a service's image lines (the compose
// file and each application and database that runs the image) or the variable that sets the image, then a restart;
// a Compose app's image override per Compose service or the variable, then a deploy. A newer build of the same tag
// changes nothing but waits the scanned digest for the next start (ImageStartPin, image-scan/start-pin.ts). Every path
// puts the old configuration back when the deploy or the restart cannot start, in Coolify's order (what Coolify has
// already written when a later check refuses stays written, as there).
//
// The algorithm runs over `UpdateImageEffects`: the writes, the pins, the variables and the runs. The handler's are SQL
// in the request's transaction, and the deploy and the restarts are queued for after the commit
// (handlers/image-scan-pages.ts); src/update-image.test.ts runs it over an in-memory world against Coolify's goldens.
//
// Departures: the restart of a database or a service is queued in the deployment Workflow, so only what refuses it
// before it is queued (the server is not functional) puts the old image back — a restart that fails later on the server
// keeps the new image (Coolify's RestartDatabase and RestartService run their first steps in the request);
// ResourceStartActivity::latestRunning() of a service is not known here (no start activity is kept), so a service whose
// start runs is not refused; the audit line `ui.image_scan.image_updated` is not written (DP-241's audit sink is not wired to it yet).
import { ComposeImageVariable, ImageRef } from "./image-ref.js";
import { activeComposeImageOverrides, configuredImage, currentFor, owners, runsOtherImage } from "./resource-scans.js";
import { updateCandidates, type ApplicationModel, type DatabaseModel, type ImageScanRow, type ScanData, type ScanOwner, type ScanResource, type ServiceModel, type ServicePartModel } from "./model.js";
import { isTransferredAway } from "./model.js";
import { int, phpTrim } from "./php.js";
import { dumpYaml, parseDockerComposeYaml } from "../compose/yaml.js";
import { PhpArray, type PhpValue } from "../compose/php.js";
import { phpJsonEncodeArray } from "../applications/compose-parser.js";
import type { Json } from "./php.js";

/** ImageUpdateRefused: a refusal the page shows as its error toast. */
export class ImageUpdateRefused extends Error {}
/** AuthorizationException: Coolify's own resources (id 0). */
export class ImageUpdateForbidden extends Error {}

export const UPDATE_IMAGE_MESSAGES = {
  noComposeService: "No service of the compose file runs this image in a way Freeploy can change. Change the version in the compose file.",
  ownResources: "Freeploy does not change the images of its own resources.",
  builds: "Freeploy builds the image of this app, so there is no image to update.",
  cannot: "Freeploy cannot update the image of this resource.",
  noImages: "This update has no images.",
  notOfService: "An image of this update does not belong to this service.",
  transferred: "Another Freeploy instance manages this server now.",
  notCandidate: "This version is not one that fixes vulnerabilities of the current image.",
  variableForm: "The compose file sets this image in a way Freeploy cannot change. Change the version in the compose file.",
  otherImage: "The running image is not the scanned image. Scan it again to check for newer versions.",
  noDigest: "Freeploy does not know the digest of the newer build. Check for newer versions again.",
  deployFailed: "The deploy could not start. Freeploy kept the old image.",
  deployQueued: "A deploy of this app is already queued. Try again when it is done.",
  deployNotQueued: "The deploy could not be queued.",
  restartFailed: "The restart failed. Freeploy kept the old image.",
  startRunning: "A start of this service is running. Try again when it is done.",
  noSubResource: "No application or database of this service runs this image.",
  composeInvalid: "The compose file is not valid.",
  appComposeInvalid: "The compose file of this app is not valid.",
  serviceComposeInvalid: "The compose file of this service is not valid.",
  /** Vulnerabilities::updateImage(): what the page shows. */
  started: "Update started.",
  couldNotStart: "The update could not start.",
} as const;

/** A pin's owner: an application, a standalone database or a service. */
export interface PinTarget {
  morphClass: string;
  id: number;
}

export interface VariableRow {
  id: string | number;
  value: string | null;
  isShownOnce: boolean;
}

/** What the update writes and runs. Each write is Coolify's save() of one model. */
export interface UpdateImageEffects {
  setApplicationTag(application: ApplicationModel, tag: string | null): Promise<void>;
  setComposeOverrides(application: ApplicationModel, overrides: Record<string, { from: string; to: string }> | null): Promise<void>;
  setDatabaseImage(database: DatabaseModel, image: string): Promise<void>;
  setServiceCompose(service: ServiceModel, raw: string | null): Promise<void>;
  setPartImage(part: ServicePartModel, image: string): Promise<void>;
  /** environment_variables()->where('key', $key)->where('is_preview', false)->first() */
  findVariable(resource: ApplicationModel | ServiceModel, key: string): Promise<VariableRow | null>;
  updateVariable(resource: ApplicationModel | ServiceModel, variable: VariableRow, value: string | null): Promise<void>;
  createVariable(resource: ApplicationModel | ServiceModel, key: string, value: string): Promise<VariableRow>;
  deleteVariable(resource: ApplicationModel | ServiceModel, variable: VariableRow): Promise<void>;
  putPin(owner: PinTarget, ref: string, digest: string): Promise<void>;
  forgetPins(owner: PinTarget): Promise<void>;
  /** queue_application_deployment(): its status ('queued', 'skipped', …) and message; throws when it cannot. */
  deploy(application: ApplicationModel): Promise<{ status: string; message?: string | null }>;
  /** RestartDatabase::run(): a string is its refusal; throws when it fails. */
  restartDatabase(database: DatabaseModel): Promise<string | null>;
  /** RestartService::run($service, true); throws when it fails. */
  restartService(service: ServiceModel): Promise<void>;
  /** ResourceStartActivity::latestRunning($service->uuid) !== null */
  serviceStartRunning(service: ServiceModel): Promise<boolean>;
}

interface Change {
  owner: ScanOwner;
  old: string;
  tag: string;
  sameTag: boolean;
  digest: string | null;
}

export interface UpdateLog {
  updated: string[];
  changes: Array<{ old_ref: string; new_ref: string; kind: string }>;
}

/** $target->server of a service, else $target->destination->server. */
const serverOf = (target: ScanOwner | ServiceModel): ScanResource["destinationServer"] => {
  if (target.kind === "service") return target.server;
  if (target.kind === "serviceApplication" || target.kind === "serviceDatabase") return target.service?.server ?? null;
  return (target as ApplicationModel | DatabaseModel).destinationServer;
};

/** authorizeFor(): Coolify's own resources (id 0), a server another instance manages. The policy ran in the request. */
function authorizeFor(target: ScanOwner | ServiceModel, isCoolifyOwner: boolean): void {
  if (isCoolifyOwner || target.id === 0) throw new ImageUpdateForbidden(UPDATE_IMAGE_MESSAGES.ownResources);
  const server = serverOf(target);
  if (server && isTransferredAway(server)) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.transferred);
}

/** UpdateResourceImage::handle() */
export async function updateResourceImage(resource: ScanResource | ServicePartModel, newRef: string, data: ScanData, fx: UpdateImageEffects): Promise<UpdateLog> {
  const service = resource.kind === "service" ? resource : resource.kind === "serviceApplication" || resource.kind === "serviceDatabase" ? resource.service : null;
  authorizeFor(service ?? (resource as ScanOwner), resource.id === 0);
  if (resource.kind === "application" && resource.buildPack !== "dockerimage" && resource.buildPack !== "dockercompose") throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.builds);
  if (resource.kind !== "application" && service === null && resource.kind !== "database") throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.cannot);
  const ownerList: ScanOwner[] = resource.kind === "service" ? owners(resource) : [resource as ScanOwner];
  const [owner, scan, entry] = candidate(ownerList, newRef, data);
  const oldRef = scan.imageRef;
  const change = changeOf(owner, scan, entry, newRef);
  let updated: string[];
  if (service !== null) updated = await updateService(service, [change], data, fx);
  else if (owner.kind === "application" && owner.buildPack === "dockercompose") updated = await updateComposeApplication(owner, [change], fx);
  else if (owner.kind === "application") updated = await updateApplication(owner, change, fx);
  else updated = await updateDatabase(owner as DatabaseModel, change, fx);
  return { updated, changes: [{ old_ref: oldRef, new_ref: newRef, kind: String(entry.kind ?? "") }] };
}

/** handleParts(): several images of one service in one change and one restart. */
export async function updateResourceImageParts(service: ServiceModel, parts: Array<{ owner: ScanOwner; ref: string }>, data: ScanData, fx: UpdateImageEffects): Promise<UpdateLog> {
  authorizeFor(service, false);
  if (parts.length === 0) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.noImages);
  const ownerList = owners(service);
  const changes: Change[] = [];
  const log: UpdateLog["changes"] = [];
  for (const part of parts) {
    const owner = ownerList.find((o) => o.morphClass === part.owner.morphClass && String(o.id) === String(part.owner.id));
    if (owner === undefined) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.notOfService);
    const [, scan, entry] = candidate([owner], part.ref, data);
    changes.push(changeOf(owner, scan, entry, part.ref));
    log.push({ old_ref: scan.imageRef, new_ref: part.ref, kind: String(entry.kind ?? "") });
  }
  return { updated: await updateService(service, changes, data, fx), changes: log };
}

/** candidate(): the owner, its current scan, and the candidate entry that matches the ref. */
function candidate(ownerList: readonly ScanOwner[], newRef: string, data: ScanData): [ScanOwner, ImageScanRow, Record<string, Json>] {
  for (const owner of ownerList) {
    for (const scan of currentFor(owner, data)) {
      for (const entry of updateCandidates(scan)) {
        if (entry.ref !== newRef) continue;
        const blocked = blockedReasonOf(scan, owner, data);
        if (blocked !== null) throw new ImageUpdateRefused(blocked);
        return [owner, scan, entry];
      }
    }
  }
  throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.notCandidate);
}

/** blockedReason(): why Coolify cannot switch the image of a scan; null when it can. */
export function blockedReasonOf(scan: ImageScanRow, owner: ScanOwner, data: ScanData): string | null {
  if (owner.kind === "application" && owner.buildPack === "dockercompose") {
    const refused = composeRefusal(owner);
    if (refused !== null) return refused;
    try {
      if (composeMatches(owner, composeServices(owner), activeOverrides(owner), scan.imageRef).size === 0) return UPDATE_IMAGE_MESSAGES.noComposeService;
    } catch (e) {
      if (e instanceof ImageUpdateRefused) return e.message;
      throw e;
    }
  }
  const image = owner.kind === "application" ? "" : String(owner.image ?? "");
  if (ComposeImageVariable.hasVariable(image) && ComposeImageVariable.parse(image) === null) return UPDATE_IMAGE_MESSAGES.variableForm;
  if (runsOtherImage(scan, owner, data)) return UPDATE_IMAGE_MESSAGES.otherImage;
  return null;
}

function changeOf(owner: ScanOwner, scan: ImageScanRow, entry: Record<string, Json>, newRef: string): Change {
  return { owner, old: scan.imageRef, tag: String(ImageRef.parse(newRef).tag ?? ""), sameTag: entry.kind === "same_tag", digest: typeof entry.digest === "string" ? entry.digest : null };
}

const pinTarget = (m: { morphClass: string; id: number }): PinTarget => ({ morphClass: m.morphClass, id: m.id });

/** pin(): the scanned build of a newer build of the same tag, for the next start of `starter`. */
async function pin(starter: PinTarget, change: Change, fx: UpdateImageEffects): Promise<void> {
  if (change.digest === null) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.noDigest);
  await fx.putPin(starter, change.old, change.digest);
}

async function updateApplication(application: ApplicationModel, change: Change, fx: UpdateImageEffects): Promise<string[]> {
  const oldTag = application.dockerRegistryImageTag;
  if (change.sameTag) await pin(pinTarget(application), change, fx);
  else await fx.setApplicationTag(application, change.tag);
  await deploy(application, fx, async () => {
    if (!change.sameTag) await fx.setApplicationTag(application, oldTag);
  });
  return [application.uuid];
}

async function updateComposeApplication(application: ApplicationModel, changes: Change[], fx: UpdateImageEffects): Promise<string[]> {
  const refused = composeRefusal(application);
  if (refused !== null) throw new ImageUpdateRefused(refused);
  const services = composeServices(application);
  const oldOverrides = application.dockerComposeImageOverrides;
  const overrides: Record<string, { from: string; to: string }> = Object.fromEntries(activeOverrides(application));
  let variables = new Map<string, string>();
  const variableServices = new Map<string, string>();
  let pinned = false;
  for (const change of changes) {
    if (change.sameTag) {
      await pin(pinTarget(application), change, fx);
      pinned = true;
      continue;
    }
    const matches = composeMatches(application, services, new Map(Object.entries(overrides)), change.old);
    if (matches.size === 0) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.noComposeService);
    for (const [name, match] of matches) {
      if (match.variable !== null) {
        variables = addVariable(variables, match.variable.key, valueFor(match.variable, match.current, change.tag));
        variableServices.set(name, match.variable.key);
      } else overrides[name] = { from: services.get(name)!, to: withTag(match.current, change.tag) };
    }
  }
  for (const [name, image] of services) {
    const variable = ComposeImageVariable.parse(image);
    if (variable !== null && variables.has(variable.key) && !variableServices.has(name)) throw new ImageUpdateRefused(`The variable ${variable.key} also sets the image of ${name}. Change the versions in the compose file.`);
  }
  refuseOtherVariableUses(String(application.dockerComposeRaw ?? ""), variableServices);
  await fx.setComposeOverrides(application, Object.keys(overrides).length === 0 ? null : overrides);
  const restoreVariables = await setVariables(application, variables, fx);
  await deploy(application, fx, async () => {
    await fx.setComposeOverrides(application, oldOverrides === null || oldOverrides === undefined ? null : (oldOverrides as Record<string, { from: string; to: string }>));
    await restoreVariables();
    if (pinned) await fx.forgetPins(pinTarget(application));
  });
  return [application.uuid];
}

/** deploy(): queues a deploy; runs `restore` and refuses when it cannot start. */
async function deploy(application: ApplicationModel, fx: UpdateImageEffects, restore: () => Promise<void>): Promise<void> {
  let result: { status: string; message?: string | null };
  try {
    result = await fx.deploy(application);
  } catch {
    await restore();
    await fx.forgetPins(pinTarget(application));
    throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.deployFailed);
  }
  if (result.status !== "queued") {
    await restore();
    await fx.forgetPins(pinTarget(application));
    throw new ImageUpdateRefused(result.status === "skipped" ? UPDATE_IMAGE_MESSAGES.deployQueued : String(result.message ?? UPDATE_IMAGE_MESSAGES.deployNotQueued));
  }
}

async function updateDatabase(database: DatabaseModel, change: Change, fx: UpdateImageEffects): Promise<string[]> {
  const oldImage = String(database.image ?? "");
  if (change.sameTag) await pin(pinTarget(database), change, fx);
  else await fx.setDatabaseImage(database, withTag(oldImage, change.tag));
  const restore = async () => {
    await fx.forgetPins(pinTarget(database));
    if (!change.sameTag) await fx.setDatabaseImage(database, oldImage);
  };
  let result: string | null;
  try {
    result = await fx.restartDatabase(database);
  } catch {
    await restore();
    throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.restartFailed);
  }
  if (typeof result === "string") {
    await restore();
    throw new ImageUpdateRefused(result);
  }
  return [database.uuid];
}

async function updateService(service: ServiceModel, changes: Change[], data: ScanData, fx: UpdateImageEffects): Promise<string[]> {
  if (await fx.serviceStartRunning(service)) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.startRunning);
  const targets = new Map<string, { resource: ServicePartModel; tag: string }>();
  let variables = new Map<string, string>();
  const variableOwners: string[] = [];
  const variableServices = new Map<string, string>();
  let pinned = false;
  for (const change of changes) {
    if (change.sameTag) {
      await pin(pinTarget(service), change, fx);
      pinned = true;
      continue;
    }
    const part = change.owner as ServicePartModel;
    const raw = phpTrim(String(part.image ?? ""));
    if (ComposeImageVariable.hasVariable(raw)) {
      const variable = ComposeImageVariable.parse(raw);
      const current = configuredImage(change.owner, data);
      if (variable === null || !sameImage(current, change.old)) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.variableForm);
      refuseSharedVariable(service, variable.key, changes);
      variables = addVariable(variables, variable.key, valueFor(variable, current, change.tag));
      variableOwners.push(part.uuid);
      variableServices.set(String(part.name ?? ""), variable.key);
      continue;
    }
    const subResources = subResourcesUsing(service, change.old);
    if (subResources.length === 0) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.noSubResource);
    for (const sub of subResources) targets.set(`${sub.morphClass}:${sub.id}`, { resource: sub, tag: change.tag });
  }
  refuseOtherVariableUses(String(serviceRaw(service) ?? ""), variableServices);
  const oldCompose = serviceRaw(service);
  const oldImages = new Map([...targets].map(([key, t]) => [key, String(t.resource.image ?? "")]));
  if (targets.size > 0) {
    const compose = composeWithImages(service, targets);
    await fx.setServiceCompose(service, dumpYaml(compose, 10, 2));
    for (const t of targets.values()) await fx.setPartImage(t.resource, withTag(String(t.resource.image ?? ""), t.tag));
  }
  const restoreVariables = await setVariables(service, variables, fx);
  try {
    await fx.restartService(service);
  } catch {
    if (targets.size > 0) {
      await fx.setServiceCompose(service, oldCompose);
      for (const [key, t] of targets) await fx.setPartImage(t.resource, oldImages.get(key)!);
    }
    await restoreVariables();
    if (pinned) await fx.forgetPins(pinTarget(service));
    throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.restartFailed);
  }
  return [...new Set([...[...targets.values()].map((t) => t.resource.uuid), ...variableOwners])];
}

/** The service's docker_compose_raw, which the scan model keeps on the service as `dockerComposeRaw`. */
const serviceRaw = (service: ServiceModel): string | null => service.dockerComposeRaw ?? null;

function composeRefusal(application: ApplicationModel): string | null {
  if (application.settings?.isRawComposeDeploymentEnabled) return "This app deploys its compose file as written. Change the version in the compose file, then redeploy.";
  if (int(application.composeParsingVersion) < 3) return "Change the version in the compose file of this app, then redeploy.";
  if (filled(application.dockerComposeCustomBuildCommand)) return "This app uses a custom build command, so Freeploy cannot choose the image. Change the image in your compose file.";
  if (filled(application.dockerComposeCustomStartCommand)) return "This app uses a custom start command, so Freeploy cannot choose the image. Change the image in your compose file.";
  return null;
}

const filled = (v: string | null | undefined): boolean => v !== null && v !== undefined && phpTrim(v) !== "";

function composeServicesValue(application: ApplicationModel): PhpValue | undefined {
  try {
    const compose = parseDockerComposeYaml(String(application.dockerComposeRaw ?? ""));
    return compose instanceof PhpArray ? compose.get("services") : undefined;
  } catch {
    return undefined;
  }
}

const activeOverrides = (application: ApplicationModel) => activeComposeImageOverrides(application, composeServicesValue(application));

/** composeServices(): the images of the compose file's services, as written, by service name. */
function composeServices(application: ApplicationModel): Map<string, string> {
  const services = composeServicesValue(application);
  if (!(services instanceof PhpArray)) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.appComposeInvalid);
  const images = new Map<string, string>();
  for (const [name, service] of services) {
    const image = service instanceof PhpArray ? service.get("image") : undefined;
    if (typeof image === "string" && phpTrim(image) !== "") images.set(String(name), phpTrim(image));
  }
  return images;
}

/** composeMatches(): the services that run the image in a way Coolify can change, with the image each runs now. */
function composeMatches(application: ApplicationModel, services: Map<string, string>, overrides: Map<string, { from: string; to: string }>, imageRef: string): Map<string, { variable: ComposeImageVariable | null; current: string }> {
  const matches = new Map<string, { variable: ComposeImageVariable | null; current: string }>();
  for (const [name, image] of services) {
    const variable = ComposeImageVariable.parse(image);
    let current: string | null;
    if (variable !== null) {
      const value = application.variables.get(variable.key);
      current = variable.resolve(value === undefined || value === null ? null : String(value));
    } else current = ComposeImageVariable.hasVariable(image) ? null : (overrides.get(name)?.to ?? image);
    if (current !== null && sameImage(current, imageRef)) matches.set(name, { variable, current });
  }
  return matches;
}

/** refuseOtherVariableUses(): a changed variable must set only the image lines it changes. */
function refuseOtherVariableUses(rawCompose: string, variableServices: Map<string, string>): void {
  if (variableServices.size === 0) return;
  let compose: PhpValue | undefined;
  try {
    compose = parseDockerComposeYaml(rawCompose);
  } catch {
    compose = undefined;
  }
  if (!(compose instanceof PhpArray)) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.composeInvalid);
  const services = compose.get("services");
  for (const name of variableServices.keys()) {
    const service = services instanceof PhpArray ? services.get(name) : undefined;
    if (service instanceof PhpArray) service.delete("image");
  }
  const rest = phpJsonEncodeArray(compose);
  for (const key of new Set(variableServices.values())) {
    if (new RegExp(`\\$\\{?${key.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?![A-Za-z0-9_])`).test(rest)) throw new ImageUpdateRefused(`The compose file uses the variable ${key} in another place too. Change the version in the compose file.`);
  }
}

function sameImage(a: string, b: string): boolean {
  const first = ImageRef.tryParse(phpTrim(a));
  const second = ImageRef.tryParse(phpTrim(b));
  if (first === null || second === null) return false;
  return first.digest === null && second.digest === null && first.qualifiedName() === second.qualifiedName() && (first.tag ?? "latest") === (second.tag ?? "latest");
}

function addVariable(variables: Map<string, string>, key: string, value: string): Map<string, string> {
  const existing = variables.get(key);
  if (existing !== undefined && existing !== value) throw new ImageUpdateRefused(`The variable ${key} sets more than one of these images. Change the versions in the compose file.`);
  variables.set(key, value);
  return variables;
}

function refuseSharedVariable(service: ServiceModel, key: string, changes: Change[]): void {
  const changing = changes.map((c) => `${c.owner.morphClass}:${c.owner.id}`);
  for (const owner of owners(service)) {
    const image = ComposeImageVariable.parse(String((owner as ServicePartModel).image ?? ""));
    if (image !== null && image.key === key && !changing.includes(`${owner.morphClass}:${owner.id}`)) throw new ImageUpdateRefused(`The variable ${key} also sets the image of ${owner.name ?? ""}. Change the versions in the compose file.`);
  }
}

/** setVariables(): the variables set (a locked one or one that refers to another is refused first); what puts them back. */
async function setVariables(resource: ApplicationModel | ServiceModel, variables: Map<string, string>, fx: UpdateImageEffects): Promise<() => Promise<void>> {
  for (const key of variables.keys()) {
    const variable = await fx.findVariable(resource, key);
    if (variable !== null && variable.isShownOnce) throw new ImageUpdateRefused(`The variable ${key} is locked, so Freeploy does not change it.`);
    if (variable !== null && String(variable.value ?? "").includes("{{")) throw new ImageUpdateRefused(`The variable ${key} refers to another variable. Change the version there.`);
  }
  const old: Array<{ variable: VariableRow; value: string | null; created: boolean }> = [];
  for (const [key, value] of variables) {
    const variable = await fx.findVariable(resource, key);
    if (variable !== null) {
      old.push({ variable, value: variable.value, created: false });
      await fx.updateVariable(resource, variable, value);
    } else old.push({ variable: await fx.createVariable(resource, key, value), value: null, created: true });
  }
  return async () => {
    for (const entry of old) {
      if (entry.created) await fx.deleteVariable(resource, entry.variable);
      else await fx.updateVariable(resource, entry.variable, entry.value);
    }
  };
}

/** subResourcesUsing(): the applications and databases of a service that run the image. */
export function subResourcesUsing(service: ServiceModel, imageRef: string): ServicePartModel[] {
  const scanned = ImageRef.tryParse(imageRef);
  if (scanned === null) return [];
  return owners(service).filter((sub): sub is ServicePartModel => {
    const image = ImageRef.tryParse(phpTrim(String((sub as ServicePartModel).image ?? "")));
    if (image === null) return false;
    return image.digest === null && scanned.digest === null && image.qualifiedName() === scanned.qualifiedName() && (image.tag ?? "latest") === (scanned.tag ?? "latest");
  });
}

/** composeWithImages(): the compose file with the new image of each sub-resource; refused where it names another. */
function composeWithImages(service: ServiceModel, targets: Map<string, { resource: ServicePartModel; tag: string }>): PhpValue {
  let compose: PhpValue | undefined;
  try {
    compose = parseDockerComposeYaml(String(serviceRaw(service) ?? ""));
  } catch {
    compose = undefined;
  }
  const services = compose instanceof PhpArray ? compose.get("services") : undefined;
  if (!(compose instanceof PhpArray) || !(services instanceof PhpArray)) throw new ImageUpdateRefused(UPDATE_IMAGE_MESSAGES.serviceComposeInvalid);
  for (const { resource: sub, tag } of targets.values()) {
    const name = String(sub.name ?? "");
    const entry = services.get(name);
    const configured = entry instanceof PhpArray ? entry.get("image") : undefined;
    if (typeof configured !== "string" || phpTrim(configured) !== phpTrim(String(sub.image ?? ""))) throw new ImageUpdateRefused(`The compose file sets the image of ${name} in another way. Change it in the compose file.`);
    (entry as PhpArray).set("image", withTag(String(sub.image ?? ""), tag));
  }
  return compose;
}

/** ComposeImageVariable::valueFor(): the variable's value that starts the image with this tag. */
export function valueFor(variable: ComposeImageVariable, current: string, tag: string): string {
  return variable.tagOnly ? tag : withTag(current, tag, false);
}

/** withTag(): the configured image with another tag, keeping how the name was written. */
export function withTag(image: string, tag: string, trim = true): string {
  const value = trim ? phpTrim(image) : image;
  const lastColon = value.lastIndexOf(":");
  const lastSlash = value.lastIndexOf("/");
  const name = lastColon !== -1 && (lastSlash === -1 || lastColon > lastSlash) ? value.slice(0, lastColon) : value;
  return `${name}:${tag}`;
}
