// Derived from coollabsio/coolify@91b7e3e:app/Traits/HasSmtpServers.php, app/Livewire/Concerns/ManagesSmtpServers.php
// and app/Support/SmtpPresets.php (Apache-2.0), modified.
//
// DP-239: named SMTP servers of an email settings row. As in Coolify, the smtp_* columns always hold the server
// in use, so sending (email.ts) and /api/v1 read them as before; smtp_server_name is its name; smtp_servers holds
// the other saved servers — a JSON list, stored encrypted (`encrypted:array`: it holds their passwords; the store
// encrypts it with the org's data key, handlers/notifications.ts). Switching swaps the server in use with a saved
// one. These functions answer the changed columns; nothing here saves.
import type { SettingsRow } from "./settings.js";

/** HasSmtpServers::DEFAULT_SMTP_SERVER_NAME. */
export const DEFAULT_SMTP_SERVER_NAME = "Default";

/** HasSmtpServers::SMTP_SERVER_COLUMNS: the columns of one server, its sender included. */
export const SMTP_SERVER_COLUMNS = [
  "smtp_from_address",
  "smtp_from_name",
  "smtp_host",
  "smtp_port",
  "smtp_encryption",
  "smtp_username",
  "smtp_password",
  "smtp_timeout",
  "smtp_ehlo_domain",
] as const;

/** One saved server: its id, its name and the SMTP_SERVER_COLUMNS. */
export type SavedSmtpServer = { id: string; name: string } & Record<string, unknown>;

/** SmtpPresets::PRESETS, in their order. */
export const SMTP_PRESETS: Readonly<Record<string, { label: string; host: string; port: number; encryption: "starttls" | "tls"; username?: string }>> = {
  postshiba: { label: "PostShiba", host: "smtp.postshiba.com", port: 587, encryption: "starttls" },
  "amazon-ses": { label: "Amazon SES (us-east-1)", host: "email-smtp.us-east-1.amazonaws.com", port: 587, encryption: "starttls" },
  brevo: { label: "Brevo", host: "smtp-relay.brevo.com", port: 587, encryption: "starttls" },
  gmail: { label: "Gmail", host: "smtp.gmail.com", port: 587, encryption: "starttls" },
  mailgun: { label: "Mailgun", host: "smtp.mailgun.org", port: 587, encryption: "starttls" },
  mailjet: { label: "Mailjet", host: "in-v3.mailjet.com", port: 587, encryption: "starttls" },
  "microsoft-365": { label: "Microsoft 365", host: "smtp.office365.com", port: 587, encryption: "starttls" },
  postmark: { label: "Postmark", host: "smtp.postmarkapp.com", port: 587, encryption: "starttls" },
  "proton-mail": { label: "Proton Mail", host: "smtp.protonmail.ch", port: 587, encryption: "starttls" },
  resend: { label: "Resend", host: "smtp.resend.com", port: 465, encryption: "tls", username: "resend" },
  sendgrid: { label: "SendGrid", host: "smtp.sendgrid.net", port: 587, encryption: "starttls", username: "apikey" },
  zoho: { label: "Zoho Mail", host: "smtp.zoho.com", port: 465, encryption: "tls" },
};

/** SmtpPresets::options(). */
export const smtpPresetOptions = (): Array<{ value: string; label: string }> => Object.entries(SMTP_PRESETS).map(([value, p]) => ({ value, label: p.label }));

const filled = (v: unknown): boolean => v !== null && v !== undefined && !(typeof v === "string" && v.trim() === "");

/** smtpServerName(): the name of the server in use, "Default" when it has none. */
export function smtpServerName(row: SettingsRow): string {
  return filled(row.smtp_server_name) ? String(row.smtp_server_name) : DEFAULT_SMTP_SERVER_NAME;
}

/** savedSmtpServers(): the list as stored (the store answers the decrypted JSON text). */
export function savedSmtpServers(row: SettingsRow): SavedSmtpServer[] {
  const raw = row.smtp_servers;
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (Array.isArray(list)) return list.filter((s): s is SavedSmtpServer => !!s && typeof s === "object");
  // A PHP array with keys that are not 0…n-1 is a JSON object: array_values().
  if (list && typeof list === "object") return Object.values(list as Record<string, unknown>).filter((s): s is SavedSmtpServer => !!s && typeof s === "object");
  return [];
}

/** The text the store encrypts: json_encode() of the list. */
export const serializeSmtpServers = (servers: SavedSmtpServer[]): string => JSON.stringify(servers);

/** smtpServerOptions(): the server in use, then the saved servers. */
export function smtpServerOptions(row: SettingsRow): Array<{ value: string; label: string }> {
  return [{ value: "active", label: smtpServerName(row) }, ...savedSmtpServers(row).map((s) => ({ value: String(s.id), label: String(s.name) }))];
}

/** The server in use as a saved server. */
function activeAsSaved(row: SettingsRow, id: string): SavedSmtpServer {
  const server: SavedSmtpServer = { id, name: smtpServerName(row) };
  for (const column of SMTP_SERVER_COLUMNS) server[column] = row[column] ?? null;
  return server;
}

/**
 * keepActiveSmtpServer(): the server in use joins the saved list, so that new values can replace it. A server
 * without a host has nothing worth keeping. Answers the new list, or null when nothing changes.
 */
export function keepActiveSmtpServer(row: SettingsRow, newId: () => string): SavedSmtpServer[] | null {
  if (!filled(row.smtp_host)) return null;
  return [...savedSmtpServers(row), activeAsSaved(row, newId())];
}

/** useSmtpServer(): the columns of a saved server as the server in use. */
function useSmtpServer(server: SavedSmtpServer): SettingsRow {
  const changes: SettingsRow = { smtp_server_name: server.name ?? null };
  for (const column of SMTP_SERVER_COLUMNS) changes[column] = server[column] ?? null;
  // The integer casts of smtp_port and smtp_timeout.
  for (const column of ["smtp_port", "smtp_timeout"]) {
    const v = changes[column];
    changes[column] = v === null || v === "" || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v));
  }
  return changes;
}

/**
 * switchToSmtpServer($id): the saved server with that id is used, and the server in use joins the saved list.
 * Answers the changed columns, or null when the id is not saved.
 */
export function switchToSmtpServer(row: SettingsRow, id: string, newId: () => string): SettingsRow | null {
  const servers = savedSmtpServers(row);
  const target = servers.find((s) => s.id === id);
  if (!target) return null;
  const rest = servers.filter((s) => s.id !== id);
  const kept = filled(row.smtp_host) ? [...rest, activeAsSaved(row, newId())] : rest;
  return { ...useSmtpServer(target), smtp_servers: kept };
}

/** deleteActiveSmtpServer(): the server in use is deleted and the first saved server used. Null when none is saved. */
export function deleteActiveSmtpServer(row: SettingsRow): SettingsRow | null {
  const servers = savedSmtpServers(row);
  if (servers.length === 0) return null;
  return { ...useSmtpServer(servers[0]!), smtp_servers: servers.slice(1) };
}

/** addSmtpServer(): the fields of a new server — the template's, or empty — with the password, timeout and EHLO domain empty. */
export function newSmtpServerFields(name: string, template: string | null): Record<string, string | null> {
  const preset = template ? SMTP_PRESETS[template] : undefined;
  return {
    smtpServerName: name,
    smtpHost: preset?.host ?? null,
    smtpPort: preset ? String(preset.port) : null,
    smtpEncryption: preset?.encryption ?? "starttls",
    smtpUsername: preset?.username ?? null,
    smtpPassword: null,
    smtpTimeout: null,
    smtpEhloDomain: null,
  };
}
