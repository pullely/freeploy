// Writes cases.json, the inputs of emit.php (see README.md): `node cases.mjs > cases.json`.
//
// Each case builds one resource (a Docker image app, a Compose app, a standalone PostgreSQL or a service) with scans of
// its images and their candidate entries, then calls UpdateResourceImage::run() (`ref`) or handleParts() (`parts`).
// `restart` scripts RestartDatabase / RestartService: "ok", a refusal string, or "throw".
const entry = (ref, kind = "line", extra = {}) => ({ ref, kind, better: true, ...extra });
const B = "sha256:" + "b".repeat(64);

const cases = [
  // A Docker image app.
  { id: "app: a newer tag", app: { buildPack: "dockerimage", image: "nginx", tag: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "app: a newer build of the same tag", app: { buildPack: "dockerimage", image: "nginx", tag: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27", "same_tag", { digest: B })] }], ref: "nginx:1.27" },
  { id: "app: the same tag without a digest", app: { buildPack: "dockerimage", image: "nginx", tag: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27", "same_tag")] }], ref: "nginx:1.27" },
  { id: "app: not a candidate", app: { buildPack: "dockerimage", image: "nginx", tag: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3", "line", { better: false })] }], ref: "nginx:1.27.3" },
  { id: "app: a major version is never offered", app: { buildPack: "dockerimage", image: "nginx", tag: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:2.0", "major")] }], ref: "nginx:2.0" },
  { id: "app: built by Coolify", app: { buildPack: "nixpacks", image: null, tag: null }, scans: [], ref: "nginx:1.27.3" },
  { id: "app: runs another image", app: { buildPack: "dockerimage", image: "nginx", tag: "1.28" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "app: the server is transferred", transferred: true, app: { buildPack: "dockerimage", image: "nginx", tag: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  // A standalone database.
  { id: "database: a newer tag", database: { image: "postgres:15.0-alpine" }, scans: [{ owner: "database", ref: "postgres:15.0-alpine", entries: [entry("postgres:15.15-alpine")] }], ref: "postgres:15.15-alpine" },
  { id: "database: the name as written", database: { image: "docker.io/library/postgres:15.0-alpine" }, scans: [{ owner: "database", ref: "docker.io/library/postgres:15.0-alpine", entries: [entry("postgres:15.15-alpine")] }], ref: "postgres:15.15-alpine" },
  { id: "database: the restart refuses", database: { image: "postgres:15.0-alpine" }, scans: [{ owner: "database", ref: "postgres:15.0-alpine", entries: [entry("postgres:15.15-alpine")] }], ref: "postgres:15.15-alpine", restart: "Server is not functional" },
  { id: "database: the restart throws", database: { image: "postgres:15.0-alpine" }, scans: [{ owner: "database", ref: "postgres:15.0-alpine", entries: [entry("postgres:15.15-alpine")] }], ref: "postgres:15.15-alpine", restart: "throw" },
  { id: "database: the same tag", database: { image: "postgres:15.0-alpine" }, scans: [{ owner: "database", ref: "postgres:15.0-alpine", entries: [entry("postgres:15.0-alpine", "same_tag", { digest: B })] }], ref: "postgres:15.0-alpine" },
  { id: "database: the same tag, the restart refuses", database: { image: "postgres:15.0-alpine" }, scans: [{ owner: "database", ref: "postgres:15.0-alpine", entries: [entry("postgres:15.0-alpine", "same_tag", { digest: B })] }], ref: "postgres:15.0-alpine", restart: "Server is not functional" },
  // A Compose app from Git.
  { id: "compose: an override", compose: { services: { web: "nginx:1.27", db: "postgres:15" } }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: two services of the image", compose: { services: { web: "nginx:1.27", proxy: "docker.io/library/nginx:1.27" } }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: a variable with a default", compose: { services: { web: "${NGINX_IMAGE:-nginx:1.27}" } }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: a tag variable that is set", compose: { services: { web: "nginx:${NGINX_TAG}" } }, variables: { NGINX_TAG: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: a locked variable", compose: { services: { web: "nginx:${NGINX_TAG}" } }, variables: { NGINX_TAG: "1.27" }, locked: ["NGINX_TAG"], scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: a variable that refers to another", compose: { services: { web: "nginx:${NGINX_TAG}" } }, variables: { NGINX_TAG: "{{ project.TAG }}" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: the variable is used elsewhere", compose: { services: { web: "nginx:${NGINX_TAG}" }, environment: { web: { VERSION: "${NGINX_TAG}" } } }, variables: { NGINX_TAG: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: the variable sets another service's image", compose: { services: { web: "nginx:${TAG}", api: "node:${TAG}" } }, variables: { TAG: "1.27" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: deployed as written", compose: { services: { web: "nginx:1.27" }, raw: true }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: an old parser", compose: { services: { web: "nginx:1.27" }, parsingVersion: "2" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: a custom start command", compose: { services: { web: "nginx:1.27" }, startCommand: "docker compose up -d" }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "compose: the same tag", compose: { services: { web: "nginx:1.27" } }, scans: [{ owner: "app", ref: "nginx:1.27", entries: [entry("nginx:1.27", "same_tag", { digest: B })] }], ref: "nginx:1.27" },
  // A service.
  { id: "service: an application's image", service: { parts: { web: { image: "nginx:1.27" }, db: { image: "postgres:15", database: true } } }, scans: [{ owner: "web", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "service: a database's image, by the part", service: { parts: { web: { image: "nginx:1.27" }, db: { image: "postgres:15", database: true } } }, scans: [{ owner: "db", ref: "postgres:15", entries: [entry("postgres:15.8")] }], ref: "postgres:15.8", target: "db" },
  { id: "service: a variable sets the image", service: { parts: { web: { image: "nginx:${NGINX_TAG:-1.27}", compose: "nginx:${NGINX_TAG:-1.27}" } } }, scans: [{ owner: "web", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "service: the restart throws", service: { parts: { web: { image: "nginx:1.27" } } }, scans: [{ owner: "web", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3", restart: "throw" },
  { id: "service: the compose file names another image", service: { parts: { web: { image: "nginx:1.27", compose: "nginx:latest" } } }, scans: [{ owner: "web", ref: "nginx:1.27", entries: [entry("nginx:1.27.3")] }], ref: "nginx:1.27.3" },
  { id: "service: the same tag", service: { parts: { web: { image: "nginx:1.27" } } }, scans: [{ owner: "web", ref: "nginx:1.27", entries: [entry("nginx:1.27", "same_tag", { digest: B })] }], ref: "nginx:1.27" },
  {
    id: "service: a merged update of two parts",
    service: { parts: { n8n: { image: "n8nio/n8n:2.10.1" }, runners: { image: "n8nio/runners:2.10.1" } } },
    scans: [
      { owner: "n8n", ref: "n8nio/n8n:2.10.1", entries: [entry("n8nio/n8n:2.10.4")] },
      { owner: "runners", ref: "n8nio/runners:2.10.1", entries: [entry("n8nio/runners:2.10.4")] },
    ],
    parts: [{ owner: "n8n", ref: "n8nio/n8n:2.10.4" }, { owner: "runners", ref: "n8nio/runners:2.10.4" }],
  },
  { id: "service: a merged update without parts", service: { parts: { web: { image: "nginx:1.27" } } }, scans: [], parts: [] },
];

process.stdout.write(JSON.stringify({ runs: cases }, null, 2) + "\n");
