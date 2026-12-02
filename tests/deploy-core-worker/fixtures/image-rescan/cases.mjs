// Writes cases.json, the inputs of emit.php (see README.md): `node cases.mjs > cases.json`.
const WEB = "app0web0000000000000001";
const IMG = "app0img0000000000000001";
const FAR = "app0far0000000000000001";
const LEGACY = "legacyappuuid00000000001";
const SVC = "svc000000000000000000001";
const SVC_APP = "svcapp000000000000000001";
const SVC_DB = "svcdb0000000000000000001";
const PG = "pg00000000000000000000001";

const owners = {
  applications: [
    { name: "web", uuid: WEB, previews: [7] },
    { name: "img", uuid: IMG, build_pack: "dockerimage", image: "nginx" },
    { name: "far", uuid: FAR, server: "other", additional: true },
    { name: "legacy", uuid: LEGACY },
    { name: "elsewhere", uuid: "app0elsewhere00000000001", server: "other" },
  ],
  services: [{ name: "svc", uuid: SVC, applications: [{ name: "app", uuid: SVC_APP }], databases: [{ name: "db", uuid: SVC_DB }] }],
  databases: [{ name: "pg", uuid: PG }],
};

const ownersWorld = {
  id: "owners",
  ...owners,
  containers: [
    { image: "a", ref: `${WEB}:abc`, labels: { "coolify.applicationId": "1", "coolify.applicationUuid": WEB, "coolify.pullRequestId": "0" } },
    { image: "b", ref: `${WEB}:pr-7-abc`, labels: { "coolify.applicationUuid": WEB, "coolify.pullRequestId": "7" } },
    { image: "c", ref: `${WEB}:pr-9-abc`, labels: { "coolify.applicationUuid": WEB, "coolify.pullRequestId": "9" } },
    { image: "a", ref: "other-ref", labels: { "coolify.applicationUuid": WEB } },
    { image: "d", ref: "nginx:1.25", labels: { "coolify.applicationUuid": IMG } },
    { image: "a", ref: "nginx:latest", labels: { "coolify.applicationUuid": IMG } },
    { image: "e", ref: `${FAR}:c1`, labels: { "coolify.applicationUuid": FAR } },
    { image: "e", ref: "elsewhere:1", labels: { "coolify.applicationUuid": "app0elsewhere00000000001" } },
    { image: "f", ref: "legacy:1", labels: { "coolify.applicationId": "99", "com.docker.compose.project": "something", "coolify.name": `${LEGACY}-104512123456` } },
    { image: "1", ref: "nginx:1", labels: { "coolify.serviceUuid": SVC, "coolify.service.subType": "application", "coolify.service.subUuid": SVC_APP } },
    { image: "2", ref: "postgres:16", labels: { "coolify.serviceId": "5", "com.docker.compose.project": SVC, "coolify.service.subType": "database", "com.docker.compose.service": "db" } },
    { image: "3", ref: "", labels: { "coolify.databaseUuid": PG } },
    { image: "4", ref: `${WEB}:run`, labels: { "coolify.applicationUuid": WEB, "com.docker.compose.oneoff": "True" } },
    { image: "5", ref: "x:1", labels: { "coolify.applicationUuid": "nope" } },
    { image: "6", ref: "x:2", labels: {} },
    "not json",
    '{"id":"sha256:xyz","ref":"x","labels":{}}',
    { image: "7", ref: "postgres:17", labels: { 123: "x", "coolify.databaseUuid": PG, obj: { a: 1 }, flag: true, n: 5 } },
    { image: "8", ref: "postgres:15", labels: { "coolify.databaseId": "3", "com.docker.compose.project": PG } },
  ],
};

const retentionScans = [
  { uuid: "s01", owner: "web", image: "a", ref: `${WEB}:c1`, minutes_ago: 1 },
  { uuid: "s02", owner: "web", image: "b", ref: `${WEB}:pr-9-x`, minutes_ago: 2 },
  { uuid: "s03", owner: "web", image: "c", ref: `${WEB}:pr-7-x`, minutes_ago: 3 },
  { uuid: "s04", owner: "web", image: "d", ref: `${WEB}:c2`, minutes_ago: 4 },
  { uuid: "s05", owner: "web", image: "e", ref: `${WEB}:other`, minutes_ago: 5 },
  { uuid: "s06", owner: "web", image: "f", ref: `${WEB}:c3`, minutes_ago: 6 },
  { uuid: "s07", owner: "web", image: "1", ref: `${WEB}:c4`, minutes_ago: 7 },
  { uuid: "s08", owner: "web", image: "2", ref: "x:y", deployment: 1, minutes_ago: 8 },
  { uuid: "s09", owner: "web", image: "3", ref: "x:z", deployment: 4, minutes_ago: 9 },
  { uuid: "s10", owner: "web", image: "4", ref: `${WEB}:pr-9-zz`, minutes_ago: 10 },
  { uuid: "s11", owner: "web", image: "5", ref: `${WEB}:c5`, minutes_ago: 11 },
  { uuid: "o01", owner: "web", image: "6", ref: `${WEB}:old`, minutes_ago: 50, server: "other" },
  ...["a", "b", "c", "d", "e", "f"].map((image, i) => ({ uuid: `p0${i + 1}`, owner: "pg", image, ref: `postgres:1${i}`, minutes_ago: i + 1 })),
  { uuid: "v01", owner: "svc/app", image: "a", ref: "nginx:1", minutes_ago: 1 },
];

const retention = (id, extra = {}) => ({
  id,
  applications: [
    {
      name: "web",
      uuid: WEB,
      keep: 2,
      previews: [7],
      deployments: [
        { commit: "c1", minutes_ago: 10 },
        { commit: "c2", minutes_ago: 20 },
        { commit: "c3", minutes_ago: 30 },
        { commit: "c4", minutes_ago: 40 },
        { commit: "p7", pr: 7, minutes_ago: 5 },
        { commit: "c5", status: "failed", minutes_ago: 3 },
        { commit: "c2", minutes_ago: 50 },
      ],
    },
  ],
  services: owners.services,
  databases: owners.databases,
  scans: retentionScans,
  containers: [
    { image: "a", ref: `${WEB}:c1`, labels: { "coolify.applicationUuid": WEB } },
    { image: "4", ref: `${WEB}:pr-9-zz`, labels: { "coolify.applicationUuid": WEB } },
    { image: "a", ref: "postgres:10", labels: { "coolify.databaseUuid": PG } },
  ],
  ...extra,
});

const cases = {
  cron: [0, 1, 59, 60, 61, 119, 120, 179, 180, 181, 1000, 12345],
  failures: [
    { id: "days in a row", steps: [["2026-11-01 03:00:00", "fail"], ["2026-11-01 09:00:00", "fail"], ["2026-11-02 03:00:00", "fail"], ["2026-11-02 08:00:00", "notify"], ["2026-11-03 03:00:00", "fail"], ["2026-11-04 03:00:00", "ok"], ["2026-11-05 03:00:00", "fail"]] },
    { id: "a gap", steps: [["2026-11-01 03:00:00", "fail"], ["2026-11-03 03:00:00", "fail"]] },
    { id: "nothing to notify", steps: [["2026-11-01 03:00:00", "notify"], ["2026-11-01 04:00:00", "ok"]] },
    { id: "past midnight", steps: [["2026-11-01 23:59:00", "fail"], ["2026-11-02 00:01:00", "fail"]] },
  ],
  worlds: [
    ownersWorld,
    retention("retention"),
    retention("retention off", { retention_disabled: true }),
    retention("retention keep 0", { applications: [{ ...retention("x").applications[0], keep: 0 }] }),
    { id: "listing failed", ...owners, containers: [], listing: "coolify-scan-exit containers 1\ncoolify-scan-payload\n" },
    { id: "no marker", ...owners, containers: [], listing: "" },
    { id: "nothing runs", ...owners, containers: [], listing: "coolify-scan-exit containers 0\ncoolify-scan-payload\n" },
    { id: "truncated", ...owners, containers: [{ image: "a", ref: `${WEB}:abc`, labels: { "coolify.applicationUuid": WEB, "some.padding.label": "p".repeat(150) } }], pad: 60000 },
  ],
};
process.stdout.write(JSON.stringify(cases, null, 2) + "\n");
