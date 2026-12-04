// DP-307: the Docker installation gives a server without swap a swap file. The script runs here for real under sh,
// against a scratch directory: its absolute paths (/proc/meminfo, /swapfile, /etc/fstab, /etc/sysctl.d) are moved
// into it, and the commands that touch the system (fallocate, mkswap, swapon, sysctl, df) are fakes on PATH.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sudoCommands } from "@deploy-core-worker/executor";
// connection.ts first: it and install.ts import each other, and connection.ts reads install.ts's constants as it loads.
import "@deploy-core-worker/servers/connection";
import { ensureSwapCommand, installDockerCommands, SWAP_OFF_LINE, SWAP_SCRIPT, swapScript } from "@deploy-core-worker/servers/install";
import { createSwapNow, saveSwap, SWAP_MESSAGES, swapResult, validateSwap } from "@deploy-core-worker/servers/swap";
import type { ServerSettingsContext } from "@deploy-core-worker/servers/settings";
import { UI_AUDIT_ROUTES, withRequestAudit } from "@deploy-core-worker/audit/request-audit";
import type { AuditContext } from "@deploy-core-worker/audit/audit-log";

interface Box {
  dir: string;
  run(): string;
  fstab(): string;
  swapfile: string;
}

function box(opts: { swapKb: number; memKb: number; freeKb: number; swaponExit?: number; fstab?: string; sizeMb?: number }): Box {
  const dir = mkdtempSync(join(tmpdir(), "swap-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "sysctl.d"));
  writeFileSync(join(dir, "meminfo"), `MemTotal:       ${opts.memKb} kB\nMemFree:          16384 kB\nSwapTotal:      ${opts.swapKb} kB\n`);
  writeFileSync(join(dir, "fstab"), opts.fstab ?? "UUID=abc / ext4 defaults 0 1\n");
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake("fallocate", `echo "$*" >> "${dir}/calls"; : > "$3"`);
  fake("mkswap", `echo "mkswap $*" >> "${dir}/calls"`);
  fake("swapon", `echo "swapon $*" >> "${dir}/calls"; exit ${opts.swaponExit ?? 0}`);
  fake("sysctl", `echo "sysctl $*" >> "${dir}/calls"`);
  fake("df", `echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "/dev/sda1 40000000 1000 ${opts.freeKb} 1% /"`);
  const script = (opts.sizeMb === undefined ? SWAP_SCRIPT : swapScript(opts.sizeMb)).replaceAll("/proc/meminfo", join(dir, "meminfo"))
    .replaceAll("/swapfile", join(dir, "swapfile"))
    .replaceAll("/etc/fstab", join(dir, "fstab"))
    .replaceAll("/etc/sysctl.d", join(dir, "sysctl.d"));
  return {
    dir,
    swapfile: join(dir, "swapfile"),
    // The installation's line, with the scratch paths' script in place of the real one.
    run: () => execFileSync("sh", ["-ec", ensureSwapCommand().replace(/^sh -c 'echo [A-Za-z0-9+/=]+ /, `sh -c 'echo ${Buffer.from(script).toString("base64")} `)], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" }),
    fstab: () => readFileSync(join(dir, "fstab"), "utf8"),
  };
}

const boxes: Box[] = [];
const make = (opts: Parameters<typeof box>[0]) => {
  const b = box(opts);
  boxes.push(b);
  return b;
};
afterAll(() => boxes.forEach((b) => rmSync(b.dir, { recursive: true, force: true })));

describe("the swap file of a server installation (DP-307)", () => {
  it("runs right after Docker is installed, on every OS, and survives the sudo rewriting of a non-root user", () => {
    for (const os of ["ubuntu debian raspbian pop", "centos fedora rhel ol rocky amzn almalinux", "alpine", "arch"]) {
      for (const swarm of [false, true]) expect(installDockerCommands(os, swarm)[2]).toBe(ensureSwapCommand());
    }
    expect(Buffer.from(/^sh -c 'echo ([A-Za-z0-9+/=]+) /.exec(ensureSwapCommand())![1]!, "base64").toString("utf8")).toBe(SWAP_SCRIPT);
    expect(ensureSwapCommand()).toMatch(/ \| base64 -d \| sh \|\| echo "Swap: skipped\."'$/);
    // DP-162: a non-root user's line becomes one `sudo sh -c '…'`, so the whole script runs as root, its text untouched.
    expect(sudoCommands({ user: "deploy" }, [ensureSwapCommand()])).toEqual([`sudo ${ensureSwapCommand()}`]);
    expect(sudoCommands({ user: "root" }, [ensureSwapCommand()])).toEqual([ensureSwapCommand()]);
    expect(() => execFileSync("sh", ["-n"], { input: SWAP_SCRIPT })).not.toThrow();
  });

  it("a 1 GB server without swap gets a 1 GB swap file, in fstab once, and a modest swappiness", () => {
    const b = make({ swapKb: 0, memKb: 1_000_000, freeKb: 30_000_000 });
    expect(b.run()).toContain("Swap: 976 MB swap file enabled.");
    expect(existsSync(b.swapfile)).toBe(true);
    const calls = readFileSync(join(b.dir, "calls"), "utf8");
    expect(calls).toContain(`-l 976M ${b.swapfile}`);
    expect(calls).toContain(`swapon ${b.swapfile}`);
    expect(calls).toContain("sysctl -w vm.swappiness=10");
    expect(b.fstab()).toBe(`UUID=abc / ext4 defaults 0 1\n${b.swapfile} none swap sw 0 0\n`);
    expect(readFileSync(join(b.dir, "sysctl.d", "99-freeploy-swap.conf"), "utf8")).toBe("vm.swappiness=10\n");
  });

  it("a larger server's swap file stops at 2 GB", () => {
    const b = make({ swapKb: 0, memKb: 16_000_000, freeKb: 100_000_000 });
    expect(b.run()).toContain("Swap: 2048 MB swap file enabled.");
  });

  it("is idempotent: active swap is left as it is, and so is an inactive /swapfile", () => {
    const b = make({ swapKb: 2_097_148, memKb: 1_000_000, freeKb: 30_000_000 });
    expect(b.run()).toContain("Swap: already active (2047 MB), left as it is.");
    expect(existsSync(b.swapfile)).toBe(false);
    expect(b.fstab()).toBe("UUID=abc / ext4 defaults 0 1\n");
    const c = make({ swapKb: 0, memKb: 1_000_000, freeKb: 30_000_000 });
    writeFileSync(c.swapfile, "");
    expect(c.run()).toContain("left alone");
    expect(existsSync(join(c.dir, "calls"))).toBe(false);
  });

  it("never fails the installation: too little disk, or a server that refuses a swap file, skips it", () => {
    const disk = make({ swapKb: 0, memKb: 1_000_000, freeKb: 2_500_000 });
    expect(disk.run()).toContain("Swap: not enough free disk for a 976 MB swap file; skipped.");
    expect(existsSync(disk.swapfile)).toBe(false);
    const refused = make({ swapKb: 0, memKb: 1_000_000, freeKb: 30_000_000, swaponExit: 1 });
    expect(refused.run()).toContain("Swap: this server does not accept a swap file; skipped.");
    expect(existsSync(refused.swapfile)).toBe(false);
    expect(refused.fstab()).toBe("UUID=abc / ext4 defaults 0 1\n");
  });
});

describe("a server's swap settings and Create swap now (DP-333)", () => {
  it("the size the settings set replaces the memory's, and the install line can be turned off", () => {
    const b = make({ swapKb: 0, memKb: 1_000_000, freeKb: 30_000_000, sizeMb: 1536 });
    expect(b.run()).toContain("Swap: 1536 MB swap file enabled.");
    expect(readFileSync(join(b.dir, "calls"), "utf8")).toContain(`-l 1536M ${b.swapfile}`);
    expect(swapScript()).toBe(SWAP_SCRIPT);
    expect(Buffer.from(/^sh -c 'echo ([A-Za-z0-9+/=]+) /.exec(ensureSwapCommand(1536))![1]!, "base64").toString("utf8")).toBe(swapScript(1536));
    expect(installDockerCommands("ubuntu debian", false, { onInstall: true, sizeMb: 1536 })[2]).toBe(ensureSwapCommand(1536));
    expect(installDockerCommands("ubuntu debian", false, { onInstall: false, sizeMb: null })[2]).toBe(SWAP_OFF_LINE);
    expect(installDockerCommands("ubuntu debian", false)[2]).toBe(ensureSwapCommand());
  });

  it("validates the section: a boolean opt-out and an empty size or 256 to 16384 MB", () => {
    expect(validateSwap({ swapOnInstall: false, swapSizeMb: "" })).toEqual({ ok: true, input: { swapOnInstall: false, swapSizeMb: null } });
    expect(validateSwap({ swapOnInstall: true, swapSizeMb: "1024" })).toEqual({ ok: true, input: { swapOnInstall: true, swapSizeMb: 1024 } });
    expect(validateSwap({ swapOnInstall: true, swapSizeMb: 100 })).toEqual({ ok: false, errors: { swapSizeMb: [SWAP_MESSAGES.sizeInteger] } });
    expect(validateSwap({ swapOnInstall: "yes", swapSizeMb: "1.5" })).toEqual({ ok: false, errors: { swapOnInstall: [SWAP_MESSAGES.onInstallBoolean], swapSizeMb: [SWAP_MESSAGES.sizeInteger] } });
  });

  type Row = { id: string; uuid: string; name: string; ip: string; is_reachable: boolean; is_usable: boolean; force_disabled: boolean; server_metadata: unknown };
  const row = (over: Partial<Row> = {}): Row => ({ id: "7", uuid: "srv1", name: "web", ip: "203.0.113.10", is_reachable: true, is_usable: true, force_disabled: false, server_metadata: null, ...over });
  function ctxOf(server: Row | null, opts: { remote?: boolean; size?: number | null; output?: string } = {}) {
    const ran: string[][] = [];
    const saved: unknown[] = [];
    let settings = { swapOnInstall: true, swapSizeMb: opts.size ?? null };
    const ctx = {
      store: {
        findServer: async () => server,
        swapSettings: async () => settings,
        saveSwapSettings: async (_id: string | number, s: typeof settings) => {
          saved.push(s);
          settings = s;
        },
      },
      cipher: {},
      remote:
        opts.remote === false
          ? null
          : async () => ({
              run: async (commands: string[]) => {
                ran.push(commands);
                return opts.output ?? "Swap: creating a 1024 MB swap file at /swapfile...\nSwap: 1024 MB swap file enabled.";
              },
              exec: async () => ({ stdout: [], stderr: [], exitCode: 0, hostKey: null }),
            }),
    } as unknown as ServerSettingsContext;
    return { ctx, ran, saved };
  }

  it("saves the settings and names the changed fields", async () => {
    const { ctx, saved } = ctxOf(row());
    expect(await saveSwap(ctx, "srv1", { swapOnInstall: false, swapSizeMb: null })).toMatchObject({ changedFields: ["swap_on_install"], message: SWAP_MESSAGES.saved });
    expect(await saveSwap(ctx, "srv1", { swapOnInstall: false, swapSizeMb: null })).toMatchObject({ changedFields: [] });
    expect(saved).toHaveLength(2);
    expect(await saveSwap(ctxOf(null).ctx, "srv1", { swapOnInstall: true, swapSizeMb: null })).toBeNull();
  });

  it("runs the swap script with the section's size over SSH, and reports what it did", async () => {
    const { ctx, ran } = ctxOf(row(), { size: 1024 });
    expect(await createSwapNow(ctx, "srv1")).toEqual({ created: { message: "Swap: 1024 MB swap file enabled.", result: "created", output: expect.any(String), sizeMb: 1024 } });
    expect(ran).toEqual([[ensureSwapCommand(1024)]]);
    expect(swapResult("Swap: already active (2047 MB), left as it is.")).toEqual({ message: "Swap: already active (2047 MB), left as it is.", result: "already_active" });
    expect(swapResult("Swap: not enough free disk for a 976 MB swap file; skipped.").result).toBe("skipped");
  });

  it("refuses a server another instance manages, one that is not functional, and runs nothing without the executor", async () => {
    const away = ctxOf(row({ server_metadata: { transfer: { status: "transferred" } } }));
    expect(await createSwapNow(away.ctx, "srv1")).toEqual({ error: SWAP_MESSAGES.transferred, status: 422 });
    const down = ctxOf(row({ is_reachable: false }));
    expect(await createSwapNow(down.ctx, "srv1")).toEqual({ error: SWAP_MESSAGES.notFunctional, status: 422 });
    expect(await createSwapNow(ctxOf(row(), { remote: false }).ctx, "srv1")).toEqual({ error: SWAP_MESSAGES.noExecutor, status: 501 });
    expect([...away.ran, ...down.ran]).toEqual([]);
    expect(await createSwapNow(ctxOf(null).ctx, "srv1")).toBeNull();
  });
});

describe("the swap section's audit lines (DP-333)", () => {
  const line = async (method: string, path: string, answer: unknown, status = 200) => {
    const lines: Array<{ event: string; context: AuditContext }> = [];
    await withRequestAudit(
      new Request(`https://x/${path}`, { method, ...(method === "PATCH" ? { body: "{}", headers: { "content-type": "application/json" } } : {}) }),
      { routes: UI_AUDIT_ROUTES, path, orgId: "00000000-0000-0000-0000-00000000000a", actor: { subjectId: "usr_1", subjectType: "user" }, requestId: "req_1" },
      async (_a, event, context) => (lines.push({ event, context }), true),
      async () => ({ type: "server", name: "web-1" }),
      async () => new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } }),
    );
    return lines;
  };

  it("writes ui.server.swap.updated with the changed fields and ui.server.swap_created with what the script did", async () => {
    expect(await line("PATCH", "servers/srv1/swap", { data: { settings: {}, changedFields: ["swap_size_mb"] } })).toEqual([
      { event: "ui.server.swap.updated", context: { server_uuid: "srv1", server_name: "web-1", changed_fields: ["swap_size_mb"] } },
    ]);
    expect(await line("POST", "servers/srv1/swap/create", { data: { message: "Swap: 1024 MB swap file enabled.", result: "created", sizeMb: 1024 } })).toEqual([
      { event: "ui.server.swap_created", context: { server_uuid: "srv1", server_name: "web-1", result: "created", size_mb: 1024 } },
    ]);
    expect(await line("POST", "servers/srv1/swap/create", { error: { message: "no" } }, 422)).toEqual([]);
  });
});
