// DP-239: the named SMTP servers of a team's email page. The row operations are held to what Coolify's own
// HasSmtpServers does (fixtures/notifications/smtp-servers-goldens.json, emitted by smtp-servers-emit.php);
// the page's actions (ManagesSmtpServers: add with a template, save a new server, switch, rename, delete) run on
// an in-memory store, with Coolify's messages.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SMTP_PRESETS,
  SMTP_SERVER_COLUMNS,
  deleteActiveSmtpServer,
  keepActiveSmtpServer,
  savedSmtpServers,
  smtpPresetOptions,
  smtpServerName,
  switchToSmtpServer,
} from "@deploy-core-worker/notifications/smtp-servers";
import { emailView, runEmailAction, smtpRequiresLogin, ValidationFailed, SettingsError, type SettingsRow, type SettingsStore } from "@deploy-core-worker/notifications/settings";

interface Step {
  id: string;
  answer: boolean | null;
  state: { smtp_server_name: string | null; name: string; columns: Record<string, unknown>; smtp_servers: unknown[] | null; saved: unknown[] };
}
const goldens = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "notifications", "smtp-servers-goldens.json"), "utf8")) as {
  steps: Step[];
  preset_options: Array<{ value: string; label: string }>;
  presets: Record<string, unknown>;
  requires_login: Array<[string | null, boolean]>;
};

const uuids = () => {
  let i = 0;
  return () => `00000000-0000-4000-8000-${String(++i).padStart(12, "0")}`;
};

function server(host: string, port: number, user: string): SettingsRow {
  return {
    smtp_from_address: `noreply@${host}`,
    smtp_from_name: `From ${host}`,
    smtp_host: host,
    smtp_port: port,
    smtp_encryption: "starttls",
    smtp_username: user,
    smtp_password: `secret-${user}`,
    smtp_timeout: 30,
    smtp_ehlo_domain: null,
  };
}

function stateOf(row: SettingsRow): Step["state"] {
  const columns: Record<string, unknown> = {};
  for (const c of SMTP_SERVER_COLUMNS) columns[c] = row[c] ?? null;
  return { smtp_server_name: (row.smtp_server_name as string | null) ?? null, name: smtpServerName(row), columns, smtp_servers: (row.smtp_servers as unknown[] | null) ?? null, saved: savedSmtpServers(row) };
}

describe("HasSmtpServers on the instance's settings (DP-253)", () => {
  it("InstanceSettings' trait answers every step as EmailNotificationSettings' does, so the team's port holds for the instance", () => {
    const instance = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "notifications", "smtp-servers-instance-goldens.json"), "utf8")) as typeof goldens;
    expect(instance.steps.length).toBe(goldens.steps.length);
    expect(instance).toEqual(goldens);
  });
});

describe("HasSmtpServers, held to Coolify's PHP", () => {
  it("replays every step of smtp-servers-goldens.json", () => {
    const newId = uuids();
    const row: SettingsRow = {};
    for (const c of SMTP_SERVER_COLUMNS) row[c] = null;
    row.smtp_server_name = null;
    row.smtp_servers = null;
    const keep = () => {
      const kept = keepActiveSmtpServer(row, newId);
      if (kept) row.smtp_servers = kept;
    };
    const apply = (changes: SettingsRow | null) => {
      if (changes) Object.assign(row, changes);
      return changes !== null;
    };
    const answers: Record<string, () => boolean | null> = {
      empty: () => null,
      "keep-without-host": () => (keep(), null),
      "delete-only-server": () => apply(deleteActiveSmtpServer(row)),
      "first-server": () => (Object.assign(row, server("smtp.one.example", 587, "one")), null),
      "add-two": () => (keep(), Object.assign(row, { smtp_server_name: "Two" }, server("smtp.two.example", 2525, "two")), null),
      "add-three": () => (keep(), Object.assign(row, { smtp_server_name: "Three" }, server("smtp.resend.com", 465, "resend")), null),
      "switch-to-default": () => apply(switchToSmtpServer(row, firstId!, newId)),
      "switch-to-unknown": () => apply(switchToSmtpServer(row, "00000000-0000-4000-8000-999999999999", newId)),
      "switch-to-active-id-again": () => apply(switchToSmtpServer(row, firstId!, newId)),
      rename: () => ((row.smtp_server_name = "Renamed"), null),
      "delete-1": () => apply(deleteActiveSmtpServer(row)),
      "delete-2": () => apply(deleteActiveSmtpServer(row)),
      "delete-3": () => apply(deleteActiveSmtpServer(row)),
      "no-host-in-use": () => {
        keep();
        row.smtp_server_name = null;
        Object.assign(row, server("smtp.four.example", 25, "four"));
        keep();
        row.smtp_server_name = "No host";
        row.smtp_host = null;
        return null;
      },
      "switch-from-no-host": () => apply(switchToSmtpServer(row, String(savedSmtpServers(row)[0]!.id), newId)),
    };
    let firstId: string | null = null;
    expect(goldens.steps.map((s) => s.id)).toEqual(Object.keys(answers));
    for (const step of goldens.steps) {
      if (step.id === "switch-to-default") firstId = String(savedSmtpServers(row)[0]!.id);
      const answer = answers[step.id]!();
      expect({ id: step.id, answer, state: stateOf(row) }).toEqual({ id: step.id, answer: step.answer, state: step.state });
    }
  });

  it("the Add server modal's templates are SmtpPresets' and requiresLogin() is the same", () => {
    expect(smtpPresetOptions()).toEqual(goldens.preset_options);
    expect(SMTP_PRESETS).toEqual(goldens.presets);
    for (const [host, expected] of goldens.requires_login) expect(smtpRequiresLogin(host)).toBe(expected);
  });
});

/** One org's email row in memory; save() records the changes. */
function memory(initial: SettingsRow) {
  const row: SettingsRow = { id: 1, failure_count: 0, smtp_enabled: false, resend_enabled: false, use_instance_email_settings: false, smtp_server_name: null, smtp_servers: null, ...initial };
  const saves: SettingsRow[] = [];
  const store: SettingsStore = {
    load: async () => ({ ...row }),
    save: async (_c, changes) => {
      saves.push(changes);
      Object.assign(row, changes, { failure_count: 0 });
      return { ...row };
    },
  };
  return { row, saves, store };
}

const smtpBody = { emailProvider: "smtp", smtpFromAddress: "noreply@smtp.one.example", smtpFromName: "One", smtpHost: "smtp.one.example", smtpPort: "587", smtpEncryption: "starttls", smtpUsername: "one", smtpPassword: "secret-one" };

describe("ManagesSmtpServers: the page's actions", () => {
  it("addSmtpServer saves nothing and answers the template's fields; the next Save keeps the server in use in the list", async () => {
    const m = memory({ smtp_enabled: true, ...server("smtp.one.example", 587, "one"), smtp_from_name: "One" });
    const newId = uuids();
    await expect(runEmailAction(m.store, "addSmtpServer", { newSmtpServerName: "" }, newId)).rejects.toEqual(new ValidationFailed({ newSmtpServerName: ["Server name is required."] }));
    await expect(runEmailAction(m.store, "addSmtpServer", { newSmtpServerName: "x", newSmtpServerTemplate: "nope" }, newId)).rejects.toEqual(
      new ValidationFailed({ newSmtpServerTemplate: ["The selected new smtp server template is invalid."] }),
    );
    await expect(runEmailAction(m.store, "addSmtpServer", { newSmtpServerName: "x".repeat(256) }, newId)).rejects.toEqual(
      new ValidationFailed({ newSmtpServerName: ["The new smtp server name field must not be greater than 255 characters."] }),
    );
    const added = await runEmailAction(m.store, "addSmtpServer", { newSmtpServerName: "SendGrid", newSmtpServerTemplate: "sendgrid" }, newId);
    expect(added).toMatchObject({ saved: false, message: null });
    expect(added.draft).toEqual({
      isNewSmtpServer: true,
      smtpServerName: "SendGrid",
      smtpHost: "smtp.sendgrid.net",
      smtpPort: "587",
      smtpEncryption: "starttls",
      smtpUsername: "apikey",
      smtpPassword: null,
      smtpTimeout: null,
      smtpEhloDomain: null,
    });
    expect(m.saves).toEqual([]);
    // Without a template: empty fields, StartTLS.
    expect((await runEmailAction(m.store, "addSmtpServer", { newSmtpServerName: "Mine" }, newId)).draft).toMatchObject({ smtpHost: null, smtpPort: null, smtpEncryption: "starttls", smtpUsername: null });

    // Save the new server (the page sends its fields with isNewSmtpServer).
    const saved = await runEmailAction(
      m.store,
      "submit",
      { ...smtpBody, isNewSmtpServer: true, smtpServerName: "SendGrid", smtpHost: "smtp.sendgrid.net", smtpUsername: "apikey", smtpPassword: "SG.FAKE", smtpFromAddress: "a@example.com", smtpFromName: "SG" },
      newId,
    );
    expect(saved.message).toBe("Email notifications settings updated.");
    expect(m.row).toMatchObject({ smtp_server_name: "SendGrid", smtp_host: "smtp.sendgrid.net", smtp_password: "SG.FAKE" });
    expect(savedSmtpServers(m.row)).toEqual([{ id: "00000000-0000-4000-8000-000000000001", name: "Default", ...server("smtp.one.example", 587, "one"), smtp_from_name: "One" }]);
    const view = emailView(m.row, true);
    expect(view.smtpServerOptions).toEqual([
      { value: "active", label: "SendGrid" },
      { value: "00000000-0000-4000-8000-000000000001", label: "Default" },
    ]);
    expect(view.savedSmtpServerCount).toBe(1);
    // A saved server's settings never reach the page.
    expect(JSON.stringify(view)).not.toContain("secret-one");
    expect(JSON.stringify(emailView(m.row, false))).not.toContain("SG.FAKE");
  });

  it("instantSave of SMTP keeps the server in use too; Resend's does not touch the list", async () => {
    const m = memory({ smtp_enabled: true, ...server("smtp.one.example", 587, "one") });
    await runEmailAction(m.store, "instantSave", { ...smtpBody, type: "SMTP", smtpEnabled: true, isNewSmtpServer: true, smtpServerName: "Two", smtpHost: "smtp.two.example" }, uuids());
    expect(savedSmtpServers(m.row).map((s) => s.name)).toEqual(["Default"]);
    expect(m.row.smtp_server_name).toBe("Two");
    await runEmailAction(m.store, "instantSave", { type: "Resend", resendEnabled: false, isNewSmtpServer: true }, uuids());
    expect(savedSmtpServers(m.row).map((s) => s.name)).toEqual(["Default"]);
  });

  it("switchSmtpServer swaps the server in use with a saved one, at once", async () => {
    const two = { id: "00000000-0000-4000-8000-000000000007", name: "Two", ...server("smtp.two.example", 2525, "two") };
    const m = memory({ smtp_enabled: true, ...server("smtp.one.example", 587, "one"), smtp_servers: JSON.stringify([two]) });
    expect(await runEmailAction(m.store, "switchSmtpServer", { id: "active" })).toMatchObject({ saved: false, message: null });
    await expect(runEmailAction(m.store, "switchSmtpServer", { id: "gone" })).rejects.toEqual(new SettingsError("This SMTP server does not exist anymore. Reload the page."));
    const r = await runEmailAction(m.store, "switchSmtpServer", { id: two.id }, uuids());
    expect(r.message).toBe("Switched to SMTP server Two.");
    expect(m.row).toMatchObject({ smtp_server_name: "Two", smtp_host: "smtp.two.example", smtp_port: 2525, smtp_password: "secret-two", smtp_enabled: true });
    expect(savedSmtpServers(m.row)).toEqual([{ id: "00000000-0000-4000-8000-000000000001", name: "Default", ...server("smtp.one.example", 587, "one") }]);
  });

  it("renameSmtpServer saves only the name; deleteSmtpServer uses the next saved server", async () => {
    const two = { id: "00000000-0000-4000-8000-000000000007", name: "Two", ...server("smtp.two.example", 2525, "two") };
    const m = memory({ smtp_enabled: true, ...server("smtp.one.example", 587, "one"), smtp_servers: JSON.stringify([two]) });
    await expect(runEmailAction(m.store, "renameSmtpServer", { renamedSmtpServerName: "" })).rejects.toEqual(new ValidationFailed({ renamedSmtpServerName: ["Server name is required."] }));
    const renamed = await runEmailAction(m.store, "renameSmtpServer", { renamedSmtpServerName: "Primary", smtpHost: "unsaved.example" });
    expect(renamed.message).toBe("SMTP server renamed.");
    expect(m.saves.at(-1)).toEqual({ smtp_server_name: "Primary" });
    expect(m.row.smtp_host).toBe("smtp.one.example");
    // A new server not saved yet: Cancel, nothing changes.
    expect(await runEmailAction(m.store, "deleteSmtpServer", { isNewSmtpServer: true })).toMatchObject({ saved: false, message: null });
    const deleted = await runEmailAction(m.store, "deleteSmtpServer", {});
    expect(deleted.message).toBe("SMTP server Primary deleted. Now using Two.");
    expect(m.row).toMatchObject({ smtp_server_name: "Two", smtp_host: "smtp.two.example" });
    expect(savedSmtpServers(m.row)).toEqual([]);
    await expect(runEmailAction(m.store, "deleteSmtpServer", {})).rejects.toEqual(new SettingsError("This is the only SMTP server. To stop using SMTP, select another provider."));
  });
});
