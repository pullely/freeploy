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
import { ensureSwapCommand, installDockerCommands, SWAP_SCRIPT } from "@deploy-core-worker/servers/install";

interface Box {
  dir: string;
  run(): string;
  fstab(): string;
  swapfile: string;
}

function box(opts: { swapKb: number; memKb: number; freeKb: number; swaponExit?: number; fstab?: string }): Box {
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
  const script = SWAP_SCRIPT.replaceAll("/proc/meminfo", join(dir, "meminfo"))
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
