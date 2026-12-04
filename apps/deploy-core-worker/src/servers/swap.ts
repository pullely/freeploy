// DP-333: a server's swap (Freeploy's; Coolify creates no swap). DP-307 gives a server a swap file only while Docker is
// installed. Server → Advanced's Swap section turns that off for a server (`swapOnInstall`), sets the swap file's size,
// and creates the swap on an installed server on demand: the same idempotent script (servers/install.ts swapScript()),
// run over the SSH executor as one `sh -c` line, which leaves a server with active swap or an existing /swapfile as
// it is. Settings in deploy.server_swap_settings (migration 993); no row reads as the defaults.
import type { ServerSwapSettings } from "@saas/db/deploy";
import { ensureSwapCommand, SWAP_MAX_MB } from "./install.js";
import { isFunctional, isTransferredAway, serverShow, type ServerShow } from "./service.js";
import type { ServerSettingsContext } from "./settings.js";

export const SWAP_MIN_SIZE_MB = 256;
export const SWAP_MAX_SIZE_MB = 16384;
/** A swap file of 2 GB written with dd takes a while on a slow disk. */
export const SWAP_CREATE_TIMEOUT_SECONDS = 300;

export const SWAP_MESSAGES = {
  saved: "Swap settings saved.",
  noExecutor: "Creating swap needs the SSH executor, which is not available.",
  transferred: "This server is managed by another Freeploy instance.",
  notFunctional: "The server is not reachable. Validate it first, then create the swap.",
  noAnswer: "The server did not answer. Try again.",
  sizeInteger: `The swap size must be a whole number of MB between ${SWAP_MIN_SIZE_MB} and ${SWAP_MAX_SIZE_MB}, or empty to use the server's memory (at most ${SWAP_MAX_MB} MB).`,
  onInstallBoolean: "The swap on install field must be true or false.",
} as const;

export interface SwapPage {
  server: ServerShow;
  settings: ServerSwapSettings;
}

/** The answer of a create: the script's last "Swap: …" line, and what it did. */
export interface SwapCreated {
  message: string;
  result: "created" | "already_active" | "skipped";
  output: string;
  sizeMb: number | null;
}

export type SwapValidation = { ok: true; input: ServerSwapSettings } | { ok: false; errors: Record<string, string[]> };

/** The Swap section's form: `swapOnInstall` (boolean) and `swapSizeMb` (empty, or 256 to 16384). */
export function validateSwap(body: Record<string, unknown>): SwapValidation {
  const errors: Record<string, string[]> = {};
  const onInstall = body.swapOnInstall;
  if (typeof onInstall !== "boolean") errors.swapOnInstall = [SWAP_MESSAGES.onInstallBoolean];
  const raw = body.swapSizeMb;
  let size: number | null = null;
  if (!(raw === null || raw === undefined || raw === "")) {
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < SWAP_MIN_SIZE_MB || n > SWAP_MAX_SIZE_MB) errors.swapSizeMb = [SWAP_MESSAGES.sizeInteger];
    else size = n;
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, input: { swapOnInstall: onInstall as boolean, swapSizeMb: size } };
}

const DEFAULTS: ServerSwapSettings = { swapOnInstall: true, swapSizeMb: null };
const swapOf = async (ctx: ServerSettingsContext, serverId: string | number): Promise<ServerSwapSettings> => (ctx.store.swapSettings ? await ctx.store.swapSettings(serverId) : { ...DEFAULTS });

export async function showSwap(ctx: ServerSettingsContext, uuid: string): Promise<SwapPage | null> {
  const server = await ctx.store.findServer(uuid);
  if (!server) return null;
  return { server: serverShow(server), settings: await swapOf(ctx, server.id) };
}

/** Saves the section; `changedFields` names what changed (the audit line's). */
export async function saveSwap(ctx: ServerSettingsContext, uuid: string, input: ServerSwapSettings): Promise<{ settings: ServerSwapSettings; changedFields: string[]; message: string } | null> {
  const server = await ctx.store.findServer(uuid);
  if (!server || !ctx.store.saveSwapSettings) return null;
  const before = await swapOf(ctx, server.id);
  await ctx.store.saveSwapSettings(server.id, input);
  const changedFields = [before.swapOnInstall !== input.swapOnInstall ? "swap_on_install" : null, before.swapSizeMb !== input.swapSizeMb ? "swap_size_mb" : null].filter((f): f is string => f !== null);
  return { settings: input, changedFields, message: SWAP_MESSAGES.saved };
}

/** What the script said it did, from its last "Swap: …" line. */
export function swapResult(output: string): Pick<SwapCreated, "message" | "result"> {
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("Swap:"));
  const last = lines.at(-1) ?? "Swap: skipped.";
  const result = /swap file enabled\.$/.test(last) ? "created" : /already active/.test(last) ? "already_active" : "skipped";
  return { message: last, result };
}

/**
 * Create swap now: the script over SSH on the server, with the section's size. Refused (an error message) where the
 * executor is missing, the server is another instance's or is not functional.
 */
export async function createSwapNow(ctx: ServerSettingsContext, uuid: string): Promise<{ created: SwapCreated } | { error: string; status: 422 | 501 } | null> {
  const server = await ctx.store.findServer(uuid);
  if (!server) return null;
  if (isTransferredAway(server)) return { error: SWAP_MESSAGES.transferred, status: 422 };
  if (!isFunctional(server)) return { error: SWAP_MESSAGES.notFunctional, status: 422 };
  const remote = ctx.remote ? await ctx.remote(server.id) : null;
  if (!remote) return { error: SWAP_MESSAGES.noExecutor, status: 501 };
  const { swapSizeMb } = await swapOf(ctx, server.id);
  let output: string | null;
  try {
    output = await remote.run([ensureSwapCommand(swapSizeMb)], true, SWAP_CREATE_TIMEOUT_SECONDS);
  } catch (e) {
    return { error: e instanceof Error && e.message ? e.message : SWAP_MESSAGES.noAnswer, status: 422 };
  }
  const text = output ?? "";
  return { created: { ...swapResult(text), output: text, sizeMb: swapSizeMb } };
}
