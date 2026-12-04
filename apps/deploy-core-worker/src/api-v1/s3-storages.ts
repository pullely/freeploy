// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/S3StoragesController.php (removeSensitiveData,
// connectionFields, connectionRules, validateStorageConnection, validateBody, index, show, store, update, destroy,
// validateStorage), app/Models/S3Storage.php (connectionRules, the endpoint, bucket and region mutators, the saving and
// deleting hooks, detectPathStyleEndpoint, testConnection), app/Enums/BackupStorageType.php,
// app/Rules/{SafeWebhookUrl,ValidS3BucketName}.php and app/Support/ValidationPatterns.php (nameRules,
// descriptionRules) (Apache-2.0), modified.
//
// Coolify's /api/v1 for S3 storages (DP-81), on the storage store the Storage pages use (DP-65: packages/db's
// deploy/s3-storages.ts, the deleting hook that lets the backup schedules go) and DP-65's connection test (SafeWebhookUrl,
// the bucket name, ListObjectsV2 signed with SigV4 through the context's resolver and fetch). The key and the secret are
// the `encrypted` casts' columns. DP-325: SFTP, FTPS and WebDAV storages too, with Coolify's connectionFields() and
// connectionRules() of each type, an SFTP storage's `private_key_uuid` (sftpLoginAttributes()) and its `private_key_uuid`
// attribute; validate tests them with rclone on a server of the org (DP-313's test, which saves a new SFTP host key).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { deleteS3Storage, findSftpLoginKey, insertS3Storage, updateS3StorageColumns, type ApiRow, type S3StorageColumnChanges } from "@saas/db/deploy";
import { COOLIFY_API, coolifyJson, obj, serializeApiResponse, type CoolifyAnswer, type PhpObject } from "@saas/contracts/coolify-api";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { DESCRIPTION_PATTERN, NAME_PATTERN } from "../private-keys/validation.js";
import { S3ConnectionError, detectPathStyleEndpoint, testS3Connection } from "../s3-storages/connection.js";
import { parseUrl, safeUrlError } from "../s3-storages/safe-url.js";
import { sameServer, typeLabel } from "../s3-storages/service.js";
import { BUCKET_NAME_MESSAGE, STORAGE_TYPES, validS3BucketName } from "../s3-storages/validation.js";
import { endpointSchemes, testRcloneStorage, type RcloneStorageType } from "../s3-storages/rclone.js";
import { orgRcloneServer, sftpPrivateKeyPem } from "../s3-storages/rclone-storage.js";
import { RCLONE_MESSAGES } from "../s3-storages/rclone.js";
import { redactSensitiveText } from "../helpers/remote-process.js";
import { stripTags } from "../applications/tags.js";
import { decryptColumn, message, rowsOf, type ApiV1Context, type Rows } from "./context.js";
import { rowValue, toModel, type ModelShape } from "./models.js";
import { addError, readApiBody, validationFailed, type Errors } from "./request.js";
import { validateRules, type Rule, type Rules } from "./rules.js";

/** $hidden (key, secret) with removeSensitiveData()'s makeHidden(['id', 'private_key_id', 'privateKey']). */
const S3_STORAGE: ModelShape = { hidden: ["id", "private_key_id", "key", "secret"], dates: ["created_at", "updated_at"] };
/** connectionFields(S3) */
const S3_FIELDS = ["endpoint", "bucket", "region", "key", "secret", "use_path_style_endpoint", "skip_tls_verification"];
/** connectionFields(): S3's, SFTP's (with its private key) and the other types'. */
const connectionFields = (type: string): string[] => (type === "s3" ? S3_FIELDS : type === "sftp" ? ["endpoint", "key", "secret", "private_key_uuid"] : ["endpoint", "key", "secret"]);
/** A private key of the org that is not a Git key, by uuid (DP-325). */
type KeyLookup = (uuid: string) => Promise<{ id: string; uuid: string } | null>;
const keyLookup =
  (tx: SqlExecutor): KeyLookup =>
  (uuid) =>
    findSftpLoginKey(tx, { uuid });

const denied = async (c: ApiV1Context, write: boolean, policyMessage?: string): Promise<CoolifyAnswer | null> => ((await c.allows(write)) ? null : COOLIFY_API.unauthorized(policyMessage));
const notFound = () => message("S3 storage not found.", 404);
const inOrg = <T>(c: ApiV1Context, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> => c.sql(c.env, c.orgId, fn);
const encrypt = (tx: SqlExecutor, c: ApiV1Context, column: "key" | "secret", value: string): Promise<string> => columnCipher(tx, c.orgId, c.env.DEPLOY_ENCRYPTION_KEY, `s3_storages.${column}`).encrypt(value);
const decrypt = (tx: SqlExecutor, c: ApiV1Context, row: ApiRow, column: "key" | "secret"): Promise<string | null> => decryptColumn(tx, c, "s3_storages", column, rowValue(row, column));

/** PHP's trim() */
const phpTrim = (v: string): string => v.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
/** The endpoint, bucket and region mutators: trimmed, null when empty. */
const trimmedOrNull = (v: unknown): string | null => (typeof v === "string" && v !== "" && v !== "0" ? phpTrim(v) : null);
/** A boolean cast of a request value (Eloquent's `boolean` cast, PHP's truthiness). */
const castBool = (v: unknown): boolean => !(v === undefined || v === null || v === false || v === 0 || v === "" || v === "0");

/** routes/api.php's /s3-storages routes; null for every other path (the caller answers the fallback 404). */
export async function s3StoragesApi(c: ApiV1Context, segments: string[]): Promise<CoolifyAnswer | null> {
  const [uuid, sub, extra] = segments;
  const m = c.method;
  if (extra !== undefined) return null;
  if (uuid === undefined) return m === "GET" ? listStorages(c) : m === "POST" ? createStorage(c) : null;
  if (sub === undefined) return m === "GET" ? showStorage(c, uuid) : m === "PATCH" ? updateStorage(c, uuid) : m === "DELETE" ? deleteStorage(c, uuid) : null;
  return sub === "validate" && m === "POST" ? validateStorage(c, uuid) : null;
}

/** S3Storage::ownedByCurrentTeamAPI()->whereUuid(): the org's storage (row-level security confines it to the org). */
async function storageRow(rows: Rows, uuid: string): Promise<ApiRow | null> {
  return (await rows("s3_storages", "t.uuid = $1", [uuid]))[0] ?? null;
}

/**
 * removeSensitiveData(): the key and secret only for a token that may read secrets, an SFTP storage's private_key_uuid
 * (DP-325), then serializeApiResponse().
 */
async function serialize(tx: SqlExecutor, c: ApiV1Context, row: ApiRow): Promise<PhpObject> {
  let shown = row;
  if (c.canReadSensitive) {
    const key = await decrypt(tx, c, row, "key");
    const secret = await decrypt(tx, c, row, "secret");
    shown = row.map(([k, v]): [string, unknown] => [k, k === "key" ? key : k === "secret" ? secret : v]);
  }
  const extra: Array<[string, string | null]> = [];
  if (rowValue(row, "type") === "sftp") {
    const keyId = rowValue(row, "private_key_id");
    extra.push(["private_key_uuid", keyId === null || keyId === undefined ? null : ((await findSftpLoginKey(tx, { id: keyId as string | number }))?.uuid ?? null)]);
  }
  return serializeApiResponse(toModel(shown, S3_STORAGE, { teamId: c.orgPublicId, visible: c.canReadSensitive ? ["key", "secret"] : [], extra }));
}

async function listStorages(c: ApiV1Context): Promise<CoolifyAnswer> {
  return inOrg(c, async (tx) => {
    const out: PhpObject[] = [];
    // ownedByCurrentTeamAPI() orders by name.
    for (const row of await rowsOf(tx)("s3_storages", undefined, undefined, "name")) out.push(await serialize(tx, c, row));
    return coolifyJson(out);
  });
}

async function showStorage(c: ApiV1Context, uuid: string): Promise<CoolifyAnswer> {
  return inOrg(c, async (tx) => {
    const row = await storageRow(rowsOf(tx), uuid);
    if (!row) return notFound();
    const no = await denied(c, false);
    return no ?? coolifyJson(await serialize(tx, c, row));
  });
}

// ── validation ──────────────────────────────────────────────────────────────

/** connectionRules(S3)['endpoint']'s closure: no credentials in the URL (unless they are saved already), no control characters in its path. */
function endpointClosure(savedEndpoint: string | null): Rule {
  return {
    closure: (value) => {
      const out: string[] = [];
      const parts = typeof value === "string" ? (parseUrl(phpTrim(value)) ?? {}) : {};
      const asString = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
      if ((parts.user !== undefined || parts.pass !== undefined) && phpTrim(asString) !== phpTrim(savedEndpoint ?? "")) out.push("The endpoint must not contain a username or password. Enter the credentials in their own fields.");
      let path = parts.path ?? "";
      try {
        path = decodeURIComponent(path.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
      } catch {
        /* rawurldecode() leaves what it cannot decode */
      }
      if (/[\x00-\x1f\x7f]/.test(path)) out.push("The endpoint path must not contain control characters.");
      return out;
    },
  };
}

/** connectionRules() of an SFTP, FTPS or WebDAV storage (DP-325), with the private key as a uuid of the org (SFTP). */
function serverConnectionRules(c: ApiV1Context, type: string, partial: boolean, savedEndpoint: string | null, lookup: KeyLookup): Rules {
  const required: Rule[] = [partial ? "sometimes" : "required"];
  const rules: Rules = [
    ["endpoint", [...required, "string", "max:255", endpointClosure(savedEndpoint), { closure: async (v: unknown) => [(await safeUrlError(v, "endpoint", "endpoint", c.s3.resolve, endpointSchemes(type))) ?? ""].filter(Boolean) }]],
    // rclone reads the user from a config file line, so it must not contain line breaks or quotes.
    ["key", [...required, "string", "max:255", { regex: /^[^\x00-\x1f\x7f"]+$/ }]],
  ];
  if (type !== "sftp") return [...rules, ["secret", [...required, "string", "max:255"]]];
  return [
    ...rules,
    ["secret", [partial ? "sometimes" : { requiredWithout: "private_key_uuid" }, "nullable", "string", "max:255"]],
    ["private_key_uuid", ["nullable", "string", { exists: async (v: unknown) => typeof v === "string" && (await lookup(v)) !== null }]],
  ];
}

/** The store's and update's rules (in the controller's order), connectionRules() of the type in the middle. */
function storageRules(c: ApiV1Context, partial: boolean, savedEndpoint: string | null, type = "s3", lookup: KeyLookup = async () => null): Rules {
  const required: Rule[] = partial ? [] : ["required"];
  const name: Rule[] = partial ? ["nullable"] : ["required"];
  const head: Rules = [
    ...(partial ? [] : ([["type", [{ closure: (v: unknown) => (v === undefined || STORAGE_TYPES.includes(v as never) ? [] : ["The selected type is invalid."]) }]]] as Rules)),
    ["name", [...name, "string", "min:3", "max:255", { regex: NAME_PATTERN }]],
    ["description", ["nullable", "string", "max:255", { regex: DESCRIPTION_PATTERN }]],
  ];
  if (type !== "s3") {
    return [...head, ...serverConnectionRules(c, type, partial, savedEndpoint, lookup), ["use_path_style_endpoint", ["boolean"]], ["skip_tls_verification", ["boolean"]], ["is_usable", ["boolean"]]];
  }
  return [
    ...head,
    ["endpoint", [...required, "string", "max:255", endpointClosure(savedEndpoint), { closure: async (v: unknown) => [(await safeUrlError(v, "endpoint", "endpoint", c.s3.resolve)) ?? ""].filter(Boolean) }]],
    ["bucket", [...required, { closure: (v: unknown) => (validS3BucketName(v) ? [] : [BUCKET_NAME_MESSAGE("bucket")]) }]],
    ["region", [...required, "string", "max:255"]],
    ["key", [...required, "string", "max:255"]],
    ["secret", [...required, "string", "max:255"]],
    ["use_path_style_endpoint", ["boolean"]],
    ["skip_tls_verification", ["boolean"]],
    ["is_usable", ["boolean"]],
  ];
}

/** validateBody(): customApiValidator()'s rules, then every field that is not allowed. */
async function validateBody(all: Record<string, unknown>, allowed: readonly string[], rules: Rules): Promise<CoolifyAnswer | null> {
  const errors: Errors = [];
  await validateRules(errors, all, rules);
  for (const k of Object.keys(all)) if (!allowed.includes(k)) addError(errors, k, "This field is not allowed.");
  return errors.length ? validationFailed(errors) : null;
}

// ── writing ─────────────────────────────────────────────────────────────────

/** filled() */
const filled = (v: unknown): boolean => !(v === undefined || v === null || (typeof v === "string" && phpTrim(v) === "") || (Array.isArray(v) && v.length === 0));

/**
 * sftpLoginAttributes(): a private key uuid logs in with that key (no password), a password logs in with the password;
 * a null private_key_uuid without a password keeps the saved one, or fails when there is none. Empty when the request
 * changes neither.
 */
async function sftpLoginAttributes(all: Record<string, unknown>, lookup: KeyLookup, currentSecret: string | null = null): Promise<{ private_key_id?: string | null; secret?: string } | CoolifyAnswer> {
  if (filled(all.private_key_uuid)) return { private_key_id: (await lookup(String(all.private_key_uuid)))?.id ?? null, secret: "" };
  if (filled(all.secret)) return { private_key_id: null, secret: String(all.secret) };
  if ("private_key_uuid" in all) {
    if (!filled(currentSecret)) return coolifyJson(obj({ message: "Validation failed.", errors: obj({ secret: ["Send a password (secret) to log in without a private key."] }) }), 422);
    return { private_key_id: null };
  }
  return {};
}

const isAnswer = (v: object): v is CoolifyAnswer => "status" in v && "body" in v;

async function createStorage(c: ApiV1Context): Promise<CoolifyAnswer> {
  const no = await denied(c, true);
  if (no) return no;
  const body = await readApiBody(c.request);
  if (body.incomingError) return body.incomingError;
  const all = body.all;
  const rawType = all.type ?? "s3";
  const type = typeof rawType === "string" && (STORAGE_TYPES as readonly string[]).includes(rawType) ? rawType : null;
  const isS3 = type === "s3";
  return inOrg(c, async (tx) => {
    const lookup = keyLookup(tx);
    const invalid = await validateBody(all, ["type", "name", "description", "is_usable", ...connectionFields(type ?? "s3")], storageRules(c, false, null, type ?? "s3", lookup));
    if (invalid) return invalid;
    const login = type === "sftp" ? await sftpLoginAttributes(all, lookup) : {};
    if (isAnswer(login)) return login;
    const endpoint = trimmedOrNull(all.endpoint);
    const created = await insertS3Storage(tx, {
      orgId: c.orgId,
      uuid: newPublicId(),
      type: type ?? "s3",
      // HasSafeStringAttribute: strip_tags() on the name and the description.
      name: stripTags(String(all.name)),
      description: typeof all.description === "string" ? stripTags(all.description) : null,
      endpoint: endpoint as string,
      bucket: (isS3 ? trimmedOrNull(all.bucket) : null) as string,
      region: (isS3 ? trimmedOrNull(all.region) : "us-east-1") as string,
      // The saving hook: the key and secret trimmed.
      key: await encrypt(tx, c, "key", phpTrim(String(all.key))),
      secret: await encrypt(tx, c, "secret", phpTrim(login.secret ?? (typeof all.secret === "string" ? all.secret : ""))),
      usePathStyleEndpoint: !isS3 ? true : all.use_path_style_endpoint === undefined || all.use_path_style_endpoint === null ? detectPathStyleEndpoint(endpoint) : castBool(all.use_path_style_endpoint),
      skipTlsVerification: isS3 && castBool(all.skip_tls_verification),
      isUsable: castBool(all.is_usable),
      unusableEmailSent: false,
      privateKeyId: login.private_key_id ?? null,
    });
    return coolifyJson(obj({ uuid: created.uuid }), 201);
  });
}

async function updateStorage(c: ApiV1Context, uuid: string): Promise<CoolifyAnswer> {
  const body = await readApiBody(c.request);
  if (body.incomingError) return body.incomingError;
  const all = body.all;
  return inOrg(c, async (tx) => {
    const row = await storageRow(rowsOf(tx), uuid);
    if (!row) return notFound();
    const no = await denied(c, true);
    if (no) return no;
    const type = String(rowValue(row, "type") ?? "s3");
    const savedEndpoint = (rowValue(row, "endpoint") as string | null) ?? null;
    const allowed = ["name", "description", "is_usable", ...connectionFields(type)];
    const lookup = keyLookup(tx);
    const invalid = await validateBody(all, allowed, storageRules(c, true, savedEndpoint, type, lookup));
    if (invalid) return invalid;
    const login = type === "sftp" ? await sftpLoginAttributes(all, lookup, await decrypt(tx, c, row, "secret")) : {};
    if (isAnswer(login)) return login;
    // $storage->update(array_intersect_key($body, $allowedFields)): the mutators, the saving hook, the casts.
    const changes: S3StorageColumnChanges = {};
    if ("name" in all) changes.name = stripTags(all.name === null ? "" : String(all.name));
    if ("description" in all) changes.description = typeof all.description === "string" ? stripTags(all.description) : null;
    for (const column of ["endpoint", "bucket", "region"] as const) if (column in all) changes[column] = trimmedOrNull(all[column]);
    if ("key" in all) changes.key = await encrypt(tx, c, "key", phpTrim(String(all.key)));
    if ("secret" in all) changes.secret = await encrypt(tx, c, "secret", phpTrim(typeof all.secret === "string" ? all.secret : ""));
    for (const column of ["use_path_style_endpoint", "skip_tls_verification", "is_usable"] as const) if (column in all) changes[column] = castBool(all[column]);
    if (type !== "s3") {
      // DP-325: an SFTP storage's blank secret is not written; its login (a key or the password) instead.
      if (type === "sftp" && !filled(all.secret)) delete changes.secret;
      if ("private_key_id" in login) changes.private_key_id = login.private_key_id ?? null;
      if (login.secret !== undefined) changes.secret = await encrypt(tx, c, "secret", phpTrim(login.secret));
      // The endpoint setter: another host or port is another server, so the saved SFTP host key no longer applies.
      if ("endpoint" in changes && savedEndpoint !== null && !sameServer(savedEndpoint, changes.endpoint ?? null)) {
        changes.sftp_host_key = null;
        if (rowValue(row, "sftp_host_key") !== null && !("is_usable" in all)) changes.is_usable = false;
      }
    }
    await updateS3StorageColumns(tx, rowValue(row, "id") as string | number, changes);
    return coolifyJson(obj({ uuid }));
  });
}

async function deleteStorage(c: ApiV1Context, uuid: string): Promise<CoolifyAnswer> {
  return inOrg(c, async (tx) => {
    const row = await storageRow(rowsOf(tx), uuid);
    if (!row) return notFound();
    const no = await denied(c, true);
    if (no) return no;
    // The deleting hook (detachFromBackups()): every schedule lets the storage go first; S3 turns off where none remains.
    await deleteS3Storage(tx, rowValue(row, "id") as string | number, c.orgId);
    return message("S3 storage deleted.", 200);
  });
}

/**
 * validateStorage(): testConnection(shouldSave: true) — the endpoint and the bucket, then ListObjectsV2 (and the
 * virtual-hosted style when the provider rejects a path-style URL) — and the storage's status saved. The listing runs
 * inside the request's transaction, as Coolify's runs inside its request.
 */
async function validateStorage(c: ApiV1Context, uuid: string): Promise<CoolifyAnswer> {
  return inOrg(c, async (tx) => {
    const row = await storageRow(rowsOf(tx), uuid);
    if (!row) return notFound();
    const no = await denied(c, true);
    if (no) return no;
    const type = String(rowValue(row, "type") ?? "s3");
    if (type !== "s3") return validateServerStorage(c, tx, row, type);
    const usePathStyle = rowValue(row, "use_path_style_endpoint") === true;
    const conn = {
      endpoint: (rowValue(row, "endpoint") as string | null) ?? null,
      bucket: (rowValue(row, "bucket") as string | null) ?? null,
      region: (rowValue(row, "region") as string | null) ?? null,
      key: (await decrypt(tx, c, row, "key")) ?? "",
      secret: (await decrypt(tx, c, row, "secret")) ?? "",
      usePathStyleEndpoint: usePathStyle,
    };
    const id = rowValue(row, "id") as string | number;
    // $this->save() in testConnection()'s finally: only what changed is written.
    const save = async (changes: S3StorageColumnChanges) => {
      const dirty = Object.fromEntries(Object.entries(changes).filter(([k, v]) => rowValue(row, k) !== v)) as S3StorageColumnChanges;
      await updateS3StorageColumns(tx, id, dirty);
    };
    try {
      const tested = await testS3Connection(conn, c.s3.resolve, c.s3);
      await save({ use_path_style_endpoint: tested.usePathStyleEndpoint, unusable_email_sent: false, is_usable: true });
      return coolifyJson(obj({ valid: true, message: "S3 storage connection is valid." }));
    } catch (e) {
      if (!(e instanceof S3ConnectionError)) throw e;
      // No transactional email is sent (Freeploy's notifications have no storage alert), so unusable_email_sent stays.
      await save({ is_usable: false });
      return coolifyJson(obj({ valid: false, message: e.message }));
    }
  });
}

/**
 * DP-325: validateStorage() of an SFTP, FTPS or WebDAV storage — testConnection(shouldSave: true, acceptNewHostKey:
 * true) with rclone on a server of the org (DP-313's test: the directory listed, a small file written and deleted); an
 * SFTP storage without a saved host key saves the one its server presents. The storage's status is saved either way.
 */
async function validateServerStorage(c: ApiV1Context, tx: SqlExecutor, row: ApiRow, type: string): Promise<CoolifyAnswer> {
  const id = rowValue(row, "id") as string | number;
  const savedHostKey = (rowValue(row, "sftp_host_key") as string | null) ?? null;
  const save = async (changes: S3StorageColumnChanges) => {
    const dirty = Object.fromEntries(Object.entries(changes).filter(([k, v]) => rowValue(row, k) !== v)) as S3StorageColumnChanges;
    await updateS3StorageColumns(tx, id, dirty);
  };
  const key = (await decrypt(tx, c, row, "key")) ?? "";
  const secret = (await decrypt(tx, c, row, "secret")) ?? "";
  const privateKeyPem = await sftpPrivateKeyPem(tx, c.orgId, c.env.DEPLOY_ENCRYPTION_KEY, { type, private_key_id: (rowValue(row, "private_key_id") as string | number | null) ?? null });
  const remote = await (c.s3.server ?? (() => orgRcloneServer(c.env, c.orgId)))();
  try {
    if (!remote) throw new Error(RCLONE_MESSAGES.noServer);
    const testId = newPublicId();
    const tested = await testRcloneStorage(
      remote,
      { type: type as RcloneStorageType, endpoint: (rowValue(row, "endpoint") as string | null) ?? "", key, secret, sftpHostKey: savedHostKey, privateKeyPem },
      { acceptNewHostKey: true, container: `rclone-test-${testId}`, testFile: `.coolify-write-test-${testId.slice(0, 12)}` },
    );
    await save({ ...(type === "sftp" && savedHostKey === null ? { sftp_host_key: tested.sftpHostKey } : {}), unusable_email_sent: false, is_usable: true });
    return coolifyJson(obj({ valid: true, message: `${typeLabel(type)} storage connection is valid.` }));
  } catch (e) {
    await save({ is_usable: false });
    const text = e instanceof Error ? e.message : String(e);
    return coolifyJson(obj({ valid: false, message: redactSensitiveText(text, [secret].filter((x) => x.trim() !== "")) }));
  }
}
