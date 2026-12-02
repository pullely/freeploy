// Writes cases.json, the inputs of emit.php (see README.md): `node cases.mjs > cases.json`.
//
// A response rule answers the first SSH batch that it matches: `exact` (the whole script) or every string of `match`.
const LS = { exact: "ls /", output: "bin\nboot\netc\n" };
const osRelease = (id, extra = "") => ({ match: ["cat /etc/os-release"], output: `PRETTY_NAME="Some Linux"\nNAME="Some Linux"\nID=${id}\n${extra}VERSION_ID="1"\n` });
const REBOOT_YES = { match: ["REBOOT=unknown"], output: "REBOOT=yes\n" };
const REBOOT_NO = { match: ["REBOOT=unknown"], output: "REBOOT=no\n" };
const kernels = (lines) => ({ match: ["RUNNING|"], output: lines.join("\n") + "\n" });

const APT_LIST = [
  "Listing... Done",
  "curl/noble-updates 8.5.0-2ubuntu10.6 amd64 [upgradable from: 8.5.0-2ubuntu10.5]",
  "openssl/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]",
  "docker-ce/noble 5:27.5.1-1~ubuntu.24.04~noble amd64 [upgradable from: 5:27.4.0-1~ubuntu.24.04~noble]",
  "linux-image-generic/noble-updates,noble-security 6.8.0-45.45 amd64 [upgradable from: 6.8.0-40.40]",
  "systemd/noble-updates 255.4-1ubuntu8.5 amd64 [upgradable from: 255.4-1ubuntu8.4]",
  "nginx/noble-updates 1.24.0-2ubuntu7.2 amd64 [upgradable from: 1.24.0-2ubuntu7.1]",
  "not a package line",
].join("\n");
const aptSimulation = (packages) => [...packages.map((p) => `Inst ${p} [1.0] (2.0 Ubuntu:24.04/noble-updates [amd64])`), ...packages.map((p) => `Conf ${p} (2.0 Ubuntu:24.04/noble-updates [amd64])`), `${packages.length} upgraded, 0 newly installed, 0 to remove and 2 not upgraded.`].join("\n");
const apt = (over = {}) =>
  [
    LS,
    osRelease("ubuntu", 'ID_LIKE=debian\n'),
    { match: ["apt-get update -qq"], output: "" },
    { match: ["apt list --upgradable"], output: APT_LIST },
    { match: ["apt-mark showhold"], output: "nginx\n" },
    { match: ["Always-Include-Phased-Updates"], output: aptSimulation(["curl", "openssl", "docker-ce", "linux-image-generic", "systemd"]) },
    { match: ["apt-get -s upgrade"], output: aptSimulation(["curl", "openssl", "docker-ce", "linux-image-generic"]) },
    REBOOT_YES,
    kernels(["RUNNING|6.8.0-40-generic", "KERNEL|linux-image-6.8.0-40-generic|6.8.0-40.40", "KERNEL|linux-image-6.8.0-45-generic|6.8.0-45.45", "BOOT|newest"]),
  ].map((r) => over[r.exact ?? r.match[0]] ?? r);

const ZYPPER_LIST = `<?xml version='1.0'?>
<stream>
<message type="info">Loading repository data...</message>
<update-status version="0.6">
<update-list>
<update kind="package" name="openssl-3" edition="3.1.4-150600.5.15.1" arch="x86_64" edition-old="3.1.4-150600.5.12.1" status="needed" category="security">
<summary>Secure Sockets &amp; Transport Layer Security</summary>
<description>OpenSSL &lt;3&gt;</description>
<source url="http://download.opensuse.org/update/leap/15.6/oss" alias="repo-update"/>
</update>
<update kind="package" name="kernel-default" edition="6.4.0-150600.23.25.1" arch="x86_64" edition-old="6.4.0-150600.23.17.1">
<summary>The Standard Kernel</summary>
<description/>
<source url="http://download.opensuse.org/update/leap/15.6/oss" alias="repo-update"/>
</update>
<update kind="package" name="vim" edition="9.1.0836-150500.20.15.1" arch="x86_64" edition-old="9.1.0330-150500.20.9.1"><summary><![CDATA[Vi IMproved]]></summary><source alias="repo-oss"/></update>
</update-list>
</update-status>
</stream>
`;
const ZYPPER_SECURITY = `<?xml version='1.0'?>
<stream>
<install-summary download-size="1000" space-usage-diff="0" packages-to-change="2">
<to-upgrade>
<solvable type="package" kind="package" name="openssl-3" edition="3.1.4-150600.5.15.1" arch="x86_64" edition-old="3.1.4-150600.5.12.1" repository="repo-update"/>
<solvable type="package" kind="package" name="libopenssl3" edition="3.1.4-150600.5.15.1" arch="x86_64"/>
<solvable type="patch" kind="patch" name="openSUSE-SLE-15.6-2024-1" edition="1" arch="noarch"/>
</to-upgrade>
</install-summary>
</stream>
`;

const cases = {
  runs: [
    { id: "apt", responses: apt() },
    { id: "apt as a non-root user", user: "ubuntu", responses: apt() },
    {
      id: "apt, a failed simulation",
      responses: apt({ "Always-Include-Phased-Updates": { match: ["Always-Include-Phased-Updates"], output: "E: Could not open lock file", exitCode: 100 }, "apt-mark showhold": { match: ["apt-mark showhold"], output: "" } }),
    },
    {
      id: "linuxmint, nothing to update",
      responses: [LS, osRelease("linuxmint", "ID_LIKE=\"ubuntu debian\"\n"), { match: ["apt-get update -qq"], output: "" }, { match: ["apt list --upgradable"], output: "Listing... Done\n" }, { match: ["apt-mark showhold"], output: "" }, { match: ["apt-get"], output: "0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded." }],
    },
    {
      id: "dnf",
      responses: [
        LS,
        osRelease("rocky", 'ID_LIKE="rhel centos fedora"\n'),
        {
          match: ["dnf repoquery"],
          output: ["openssl x86_64 1:3.0.7-28.el9_4 baseos", "kernel-core x86_64 0:5.14.0-503.15.1.el9_5 baseos", "", "curl x86_64 7.76.1-31.el9 baseos", "curl x86_64 7.76.1-31.el9 appstream", "glibc-langpack-en x86_64 2.34-125.el9_5.1 baseos", "bad line"].join("\n"),
        },
        { match: ["rpm -qa"], output: ["openssl x86_64 3.0.7-27.el9", "kernel-core x86_64 5.14.0-427.13.1.el9_4", "curl x86_64 7.76.1-29.el9_4.1", "glibc-langpack-en x86_64 2.34-100.el9_4.2"].join("\n") },
        { match: ["dnf updateinfo"], output: "RLSA-2024:1234 Important/Sec. openssl-1:3.0.7-28.el9_4.x86_64\nRLSA-2024:2222 Important/Sec. kernel-core-5.14.0-503.15.1.el9_5.x86_64\nRLSA-2024:1234 Important/Sec. openssl-1:3.0.7-28.el9_4.x86_64\n" },
        REBOOT_NO,
        kernels(["RUNNING|5.14.0-427.13.1.el9_4.x86_64", "KERNEL|kernel-core|5.14.0-427.13.1.el9_4|x86_64", "KERNEL|kernel-core|5.14.0-503.15.1.el9_5|x86_64", "BOOT|5.14.0-503.15.1.el9_5.x86_64"]),
      ],
    },
    {
      id: "dnf5, the advisories failed",
      responses: [
        LS,
        osRelease("fedora"),
        { match: ["dnf repoquery"], output: "bash x86_64 5.2.26-3.fc40 updates" },
        { match: ["rpm -qa"], output: "bash x86_64 5.2.26-1.fc40" },
        { match: ["dnf updateinfo"], output: "", exitCode: 1 },
        REBOOT_NO,
        kernels(["RUNNING|6.11.4-201.fc40.x86_64"]),
      ],
    },
    {
      id: "zypper",
      responses: [LS, osRelease("opensuse-leap"), { match: ["list-updates"], output: ZYPPER_LIST }, { match: ["patch --dry-run"], output: ZYPPER_SECURITY }, { match: ["REBOOT=unknown"], output: "REBOOT=unknown" }, kernels(["RUNNING|6.4.0-150600.23.17-default", "KERNEL|kernel-default|6.4.0-150600.23.17.1|x86_64"])],
    },
    { id: "zypper, output that is not XML", responses: [LS, osRelease("sles"), { match: ["list-updates"], output: "Repository 'x' is out of date." }, { match: ["patch --dry-run"], output: "" }, REBOOT_NO, kernels([])] },
    {
      id: "pacman on manjaro",
      responses: [LS, osRelease("manjaro", "ID_LIKE=arch\n"), { match: ["checkupdates"], output: "linux 6.11.1.arch1-1 -> 6.11.2.arch1-1\ndocker 1:27.3.1-1 -> 1:27.3.1-2\n:: warning: something\nopenssl 3.3.2-1 -> 3.4.0-1\n" }, REBOOT_YES, kernels(["RUNNING|6.11.1-arch1-1"])],
    },
    {
      id: "apk",
      responses: [
        LS,
        osRelease("alpine"),
        { match: ["apk update -q"], output: "" },
        {
          match: ["apk list --upgradable"],
          output: [
            "docker-cli-compose-2.31.0-r5 x86_64 {docker-cli-compose} (Apache-2.0) [upgradable from: docker-cli-compose-2.31.0-r4]",
            "musl-1.2.5-r1 x86_64 {musl} (MIT) [upgradable from: musl-1.2.5-r0]",
            "curl-8.11.0-r2 x86_64 {curl} (curl) [upgradable from: curl-8.11.0-r1]",
          ].join("\n"),
        },
        { match: ["apk upgrade -s"], output: "(1/2) Upgrading musl (1.2.5-r0 -> 1.2.5-r1)\n(2/2) Upgrading curl (8.11.0-r1 -> 8.11.0-r2)\nOK: 300 MiB in 80 packages\n" },
        { match: ["REBOOT=unknown"], output: "REBOOT=unknown" },
        kernels(["RUNNING|6.6.58-0-virt"]),
      ],
    },
    { id: "an unsupported system", responses: [LS, osRelease("freebsd")] },
    { id: "no ID", responses: [LS, { match: ["cat /etc/os-release"], output: "NAME=Something\n" }] },
    { id: "apt-get update fails", responses: [LS, osRelease("debian"), { match: ["apt-get update -qq"], output: "", errorOutput: "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 1234 (apt-get)", exitCode: 100 }] },
    { id: "a command fails without a message", responses: [LS, osRelease("alpine"), { match: ["apk update -q"], output: "", exitCode: 2 }] },
    { id: "not reachable", responses: [{ exact: "ls /", output: "", errorOutput: "ssh: connect to host 203.0.113.10 port 22: Connection refused", exitCode: 255 }] },
  ],
  // UpdatePackage::run() on a reachable server: what it refuses, and the commands of what it starts.
  updates: [
    { id: "one apt package", packageManager: "apt", packages: ["openssl"], all: false },
    { id: "several, repeated", packageManager: "apt", packages: ["curl", "openssl", "curl", "libc6:amd64", "g++"], all: false },
    { id: "all apt", packageManager: "apt", packages: [], all: true },
    { id: "all, packages ignored", packageManager: "dnf", packages: ["; rm -rf /"], all: true },
    { id: "dnf", packageManager: "dnf", packages: ["kernel-core"], all: false },
    { id: "zypper", packageManager: "zypper", packages: ["openssl-3"], all: false },
    { id: "zypper all", packageManager: "zypper", packages: [], all: true },
    { id: "apk", packageManager: "apk", packages: ["musl", "curl"], all: false },
    { id: "apk all", packageManager: "apk", packages: [], all: true },
    { id: "pacman all", packageManager: "pacman", packages: [], all: true },
    { id: "pacman one", packageManager: "pacman", packages: ["linux"], all: false },
    { id: "none", packageManager: "apt", packages: [], all: false },
    { id: "an option", packageManager: "apt", packages: ["-y"], all: false },
    { id: "a shell", packageManager: "apt", packages: ["curl", "a;b"], all: false },
    { id: "unknown manager", packageManager: null, packages: ["curl"], all: false },
    { id: "unknown manager, all", packageManager: "brew", packages: [], all: true },
    { id: "not reachable", packageManager: "apt", packages: ["curl"], all: false, unreachable: true },
    { id: "a non-root user", packageManager: "apt", packages: ["curl"], all: false, user: "ubuntu" },
  ],
  removals: [
    { id: "apt", packageManager: "apt" },
    { id: "dnf", packageManager: "dnf" },
    { id: "zypper", packageManager: "zypper" },
    { id: "apk", packageManager: "apk" },
    { id: "none", packageManager: null },
    { id: "not reachable", packageManager: "apt", unreachable: true },
  ],
  reboots: [
    { id: "scheduled", output: "REBOOT_SCHEDULED\n" },
    { id: "no marker", output: "" },
    { id: "the command fails", output: "", errorOutput: "sudo: a password is required", exitCode: 1 },
    { id: "not functional", functional: false },
    { id: "transferred away", transferred: true },
  ],
  // ServerPatchCheckJob::handle(): what it stores and whom it notifies.
  jobs: [
    { id: "scheduled, updates", manual: false, check: "apt" },
    { id: "manual, updates", manual: true, check: "apt" },
    { id: "scheduled, up to date", manual: false, check: "linuxmint, nothing to update" },
    { id: "scheduled, a new error", manual: false, check: "apt-get update fails" },
    { id: "scheduled, the same error again", manual: false, check: "apt-get update fails", previousError: "E: earlier" },
    { id: "manual, an unsupported system", manual: true, check: "an unsupported system" },
    { id: "manual, not functional", manual: true, functional: false },
    { id: "scheduled, not functional", manual: false, functional: false },
    { id: "transferred away", manual: true, transferred: true },
  ],
};

process.stdout.write(JSON.stringify(cases, null, 2) + "\n");
