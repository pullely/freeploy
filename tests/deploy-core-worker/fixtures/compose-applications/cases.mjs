// Writes cases.json (DP-135): node cases.mjs cases.json. See README.md.
//
// A case is a Docker Compose application: its Compose file (as loadComposeFile() reads it from the repository),
// the columns of the application and its settings that differ from `defaults`, the server variant, the variables
// and storages it had before, and the domains the user set. emit.php loads the file and parses it the way
// Coolify does when it reads the file, and again the way a deployment does.
import { writeFileSync } from "node:fs";

const defaults = {
  application: {
    uuid: "app0000000000000000000001",
    name: "compose-app",
    build_pack: "dockercompose",
    git_repository: "https://github.com/example/compose-app",
    git_branch: "main",
    base_directory: "/",
    docker_compose_location: "/docker-compose.yaml",
    ports_exposes: "3000",
    compose_parsing_version: "5",
    fqdn: null,
  },
  settings: {},
  server: "default",
  variables: [],
  fileStorages: [],
  persistentStorages: [],
  domains: null,
  commit: "4f2a9c1e0b7d3a6f8e5c2b1a0d9f8e7c6b5a4d3c",
};

const cases = {};
const add = (id, compose, extra = {}) => {
  cases[id] = { compose, ...extra };
};

// ---- Images and builds.
add(
  "build-and-image",
  `services:
  app:
    build: .
    ports:
      - "3000"
    environment:
      - NODE_ENV=production
      - SERVICE_URL_APP_3000
  worker:
    build:
      context: ./worker
      dockerfile: Dockerfile.worker
      args:
        - RELEASE=1
    depends_on:
      - redis
  redis:
    image: redis:7-alpine
`,
);
add(
  "fqdn-declaration",
  `services:
  web:
    image: nginx:1.27-alpine
    environment:
      SERVICE_FQDN_WEB_80: /
      SERVICE_URL_WEB: ""
`,
);
add(
  "url-with-path",
  `services:
  api:
    image: ghcr.io/example/api:1.2.3
    environment:
      - SERVICE_URL_API_8080=/api
      - SERVICE_FQDN_API=/v1
`,
);
add(
  "service-names",
  `services:
  my-app:
    image: traefik/whoami
    environment:
      - SERVICE_URL_MY_APP_80
  api.test:
    image: traefik/whoami
    environment:
      - SERVICE_FQDN_API_TEST_8000
  admin_ui:
    image: traefik/whoami
    environment:
      - SERVICE_URL_ADMIN_UI
`,
);

// ---- Variables.
add(
  "magic-variables",
  `services:
  app:
    image: ghcr.io/example/app:latest
    environment:
      - DATABASE_URL=postgres://\${SERVICE_USER_POSTGRES}:\${SERVICE_PASSWORD_POSTGRES}@db:5432/app
      - SECRET_KEY=$SERVICE_BASE64_64_SECRET
      - HEX=\${SERVICE_HEX_32_KEY}
      - PUBLIC_URL=\${SERVICE_URL_APP}
      - PUBLIC_HOST=$SERVICE_FQDN_APP
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: \${SERVICE_USER_POSTGRES}
      POSTGRES_PASSWORD: \${SERVICE_PASSWORD_POSTGRES}
      POSTGRES_DB: \${POSTGRES_DB:-app}
    volumes:
      - pg-data:/var/lib/postgresql/data
volumes:
  pg-data:
`,
);
add(
  "variable-forms",
  `services:
  app:
    image: alpine:3.20
    command: sleep infinity
    environment:
      PLAIN: value
      EMPTY: ""
      NULLED:
      SAME: \${SAME}
      DEFAULTED: \${DEFAULTED_SOURCE:-fallback}
      DASH_DEFAULT: \${DASH_SOURCE-dash}
      REQUIRED: \${REQUIRED_SOURCE:?the source is required}
      REQUIRED_PLAIN: \${REQUIRED_PLAIN_SOURCE?}
      NESTED: \${OUTER:-\${INNER:-deep}}
      NESTED_PLAIN: \${OUTER_PLAIN:-\${INNER_PLAIN}}
      BARE: $BARE_SOURCE
      MIXED: prefix-\${MIXED_SOURCE}-suffix
      COOLIFY_LIKE: \${COOLIFY_FQDN}
      LIST_STYLE_URL: \${SERVICE_URL_APP}
      PASSTHROUGH:
      QUOTED: "with spaces"
      NUMBER: 42
      BOOL: true
`,
);
add(
  "variable-list",
  `services:
  app:
    image: alpine:3.20
    environment:
      - LIST_ONE=1
      - LIST_REF=\${LIST_REF_SOURCE:-x}
      - LIST_EMPTY=
      - LIST_BARE
    build:
      context: .
      args:
        BUILD_ARG: \${BUILD_ARG_SOURCE:-from-default}
`,
);
add(
  "saved-values",
  `services:
  app:
    image: alpine:3.20
    environment:
      EMPTY_WITH_SAVED: ""
      EMPTY_WITHOUT_SAVED: ""
      REFERENCE: \${SAVED_REFERENCE}
      DEFAULTED: \${SAVED_DEFAULTED:-default}
      SHARED: "{{environment.SHARED_VALUE}}"
`,
  {
    variables: [
      { key: "EMPTY_WITH_SAVED", value: "from the database" },
      { key: "SAVED_REFERENCE", value: "saved" },
      { key: "SAVED_DEFAULTED", value: "kept" },
      { key: "COOLIFY_BRANCH", value: "custom-branch" },
    ],
  },
);

// ---- Volumes.
add(
  "volumes",
  `services:
  app:
    image: nginx:1.27-alpine
    volumes:
      - ./data:/data
      - ./config/nginx.conf:/etc/nginx/nginx.conf:ro
      - /var/run/docker.sock:/var/run/docker.sock
      - /tmp:/tmp
      - /srv/absolute:/absolute
      - named:/named
      - named-ro:/named-ro:ro
      - type: bind
        source: ./long
        target: /long
      - type: volume
        source: long-named
        target: /long-named
      - type: bind
        source: ./missing
        target: /missing
        bind:
          create_host_path: false
      - type: bind
        source: ./file.txt
        target: /file.txt
        content: |
          hello from content
      - type: bind
        source: ./empty-dir
        target: /empty-dir
        is_directory: true
volumes:
  named:
  named-ro:
    driver: local
  long-named:
    labels:
      example.com/keep: "true"
`,
);
add(
  "external-and-network-volumes",
  `services:
  app:
    image: alpine:3.20
    volumes:
      - shared:/shared
      - nfs-data:/nfs
      - plain:/plain
volumes:
  shared:
    external: true
  nfs-data:
    driver_opts:
      type: nfs
      o: addr=10.0.0.10,rw
      device: ":/exports/data"
  plain:
`,
);
add(
  "volume-variables",
  `services:
  app:
    image: alpine:3.20
    volumes:
      - \${DATA_DIR:-./data}:/data
      - type: bind
        source: \${LONG_DIR:-./long}
        target: /long
`,
  { variables: [{ key: "LONG_DIR", value: "/srv/long" }] },
);

// ---- Networks, labels, ports.
add(
  "networks-and-labels",
  `services:
  app:
    image: traefik/whoami
    networks:
      - backend
      - frontend
    labels:
      com.example.team: platform
      com.example.cost: "$$cheap"
    ports:
      - "8080:80"
      - target: 443
        published: 8443
        protocol: tcp
    environment:
      - SERVICE_URL_APP_80
  sidecar:
    image: busybox
    network_mode: service:app
    command: sleep infinity
  db:
    image: mysql:8
    networks:
      backend:
        aliases:
          - database
networks:
  backend:
  frontend:
    name: \${FRONTEND_NETWORK:-frontend-net}
  default:
`,
);
add(
  "labels-list",
  `services:
  app:
    image: traefik/whoami
    labels:
      - traefik.enable=true
      - com.example.list=yes
    restart: always
    logging:
      driver: json-file
`,
);
add(
  "env-files",
  `services:
  app:
    image: alpine:3.20
    env_file:
      - .env.app
      - path: ./optional.env
        required: false
  other:
    image: alpine:3.20
    env_file: other.env
`,
);
add(
  "top-level-sections",
  `services:
  app:
    image: alpine:3.20
    configs:
      - app_config
    secrets:
      - app_secret
configs:
  app_config:
    file: ./config.txt
secrets:
  app_secret:
    file: ./secret.txt
`,
);

// ---- Domains the user set.
add(
  "user-domains",
  `services:
  web:
    image: nginx:1.27-alpine
    environment:
      - SERVICE_URL_WEB_80
  api:
    image: ghcr.io/example/api:1
    ports:
      - "4000"
  db:
    image: postgres:16
`,
  {
    domains: JSON.stringify({
      web: { domain: "https://www.example.com,https://example.com", redirect: "non-www" },
      api: { domain: "https://api.example.com:4000" },
      gone: { domain: "https://gone.example.com" },
    }),
  },
);
add(
  "legacy-domain-keys",
  `services:
  my-app:
    image: traefik/whoami
  api.test:
    image: traefik/whoami
`,
  { domains: JSON.stringify({ my_app: { domain: "https://legacy.example.com" }, "api.test": { domain: "" } }) },
);

// ---- Settings.
add(
  "settings-variants",
  `services:
  app:
    image: traefik/whoami
    environment:
      - SERVICE_URL_APP_80
    labels:
      - com.example.price=$$5
`,
  {
    settings: {
      connect_to_docker_network: true,
      is_container_label_escape_enabled: false,
      include_coolify_default_variables: false,
      is_force_https_enabled: false,
      is_gzip_enabled: false,
      is_stripprefix_enabled: false,
      is_consistent_container_name_enabled: true,
      custom_internal_name: "stable-name",
    },
  },
);

add(
  "saved-storages",
  `services:
  app:
    image: alpine:3.20
    volumes:
      - ./config.json:/app/config.json
      - legacy:/legacy
      - kept:/kept
volumes:
  legacy:
    external: true
  kept:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /srv/kept
`,
  {
    fileStorages: [{ fs_path: "/data/coolify/applications/app0000000000000000000001/config.json", mount_path: "/app/config.json", content: '{"saved":true}', is_directory: false }],
    persistentStorages: [
      { name: "app0000000000000000000001_legacy", mount_path: "/legacy" },
      { name: "app0000000000000000000001_kept", mount_path: "/kept", ignores_compose_driver_options: true },
    ],
  },
);

add(
  "anchors-and-extensions",
  `x-defaults: &defaults
  restart: always
  environment:
    SHARED: from-anchor
services:
  app:
    <<: *defaults
    image: ghcr.io/example/app:2
    expose:
      - "8080"
    depends_on:
      db:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:8080/health"]
      interval: 10s
    environment:
      - SERVICE_FQDN_APP
  db:
    <<: *defaults
    image: postgres:16
`,
);
add(
  "existing-fqdn-and-override",
  `services:
  app:
    image: nginx:1.25
    build: ./app
    environment:
      - SERVICE_FQDN_APP_8080=/
`,
  {
    application: { fqdn: "https://app.example.com:8080,https://www.app.example.com", docker_compose_image_overrides: { app: { from: "nginx:1.25", to: "nginx:1.25.5" } } },
    settings: { custom_container_name_prefix: "my-prefix", is_permanent_redirect_enabled: true },
  },
);
add(
  "runtime-only-volume-source",
  `services:
  app:
    image: alpine
    volumes:
      - \${BUILD_ONLY_DIR:-./fallback}:/a
      - \${RUNTIME_DIR:-./fallback-b}:/b
`,
  {
    variables: [
      { key: "BUILD_ONLY_DIR", value: "/srv/build-only", is_runtime: false },
      { key: "RUNTIME_DIR", value: "/srv/runtime" },
    ],
  },
);

// ---- Nothing to parse, and what is refused.
add(
  "dollar-escape",
  `services:
  app:
    image: alpine
    environment:
      - TEMPLATE=$$NOT_A_VARIABLE
`,
);
add("empty-file", "");
add("not-yaml", "services: [unclosed\n");
add("no-services", "version: '3.8'\nvolumes:\n  data:\n");
add("services-not-a-map", "services: just text\n");
add(
  "bad-service-name",
  `services:
  "app;rm -rf /":
    image: alpine
`,
);
add(
  "bad-volume-target",
  `services:
  app:
    image: alpine
    volumes:
      - type: bind
        source: ./data
        target: /data$(whoami)
`,
);

// ---- DP-149: previews. `preview` makes emit.php create the preview (and its preview variables) after "deploy",
// generate its domains (generate_preview_fqdn_compose) and run the deployment's pull request parse.
const previewCompose = `services:
  app:
    build: .
    environment:
      - SERVICE_URL_APP_3000
      - DATABASE_URL=postgres://app:\${SERVICE_PASSWORD_DB}@db:5432/app
      - API_KEY=\${API_KEY:-dev}
      - EMPTY_FROM_DB=
    volumes:
      - uploads:/app/uploads
      - ./config:/app/config
    depends_on:
      - db
  db:
    image: postgres:16-alpine
    environment:
      - POSTGRES_PASSWORD=\${SERVICE_PASSWORD_DB}
    volumes:
      - pgdata:/var/lib/postgresql/data
volumes:
  uploads:
  pgdata:
`;
add("preview.basic", previewCompose, {
  domains: '{"app":{"domain":"https://app.example.com"}}',
  variables: [{ key: "EMPTY_FROM_DB", value: "from-production" }],
  preview: { pull_request_id: 7, variables: [{ key: "EMPTY_FROM_DB", value: "from-preview" }] },
});
add("preview.keep-existing", previewCompose, {
  domains: '{"app":{"domain":"https://app.example.com,https://www.example.com"}}',
  preview: { pull_request_id: 8, keepExistingDomains: true, docker_compose_domains: '{"app":{"domain":"https://custom-pr.example.com"}}', fqdn: "https://custom-pr.example.com" },
});
add("preview.port-domain", previewCompose, {
  domains: '{"app":{"domain":"https://app.example.com:3000"}}',
  preview: { pull_request_id: 9 },
});
add("preview.no-domain", previewCompose, { server: "wildcard", preview: { pull_request_id: 10, generateWithoutApplicationDomain: true } });
add(
  "preview.renames",
  `services:
  web:
    image: nginx:1.27-alpine
    environment:
      - SERVICE_URL_WEB_80
      - UPSTREAM=http://api:8080
    networks:
      - shared
    depends_on:
      api:
        condition: service_started
  api:
    build:
      context: ./api
    environment:
      - SERVICE_FQDN_API_8080
    networks:
      - shared
networks:
  shared:
    name: shared-network
`,
  { preview: { pull_request_id: 12 } },
);
add("preview.connect-to-network", previewCompose, { settings: { connect_to_docker_network: true }, domains: '{"app":{"domain":"https://app.example.com"}}', preview: { pull_request_id: 13 } });
add("preview.public", previewCompose, {
  settings: { is_pr_deployments_public_enabled: true },
  domains: '{"app":{"domain":"https://app.example.com"}}',
  variables: [{ key: "EMPTY_FROM_DB", value: "same-value" }, { key: "SHARED", value: "{{project.NAME}}" }],
  preview: { pull_request_id: 14 },
});
add("preview.public-keeps-values", previewCompose, {
  settings: { is_pr_deployments_public_enabled: true },
  domains: '{"app":{"domain":"https://app.example.com"}}',
  variables: [{ key: "EMPTY_FROM_DB", value: "same-value" }],
  preview: { pull_request_id: 15, keeps_production_values: true },
});
add("preview.pull-request-file", previewCompose, {
  domains: '{"app":{"domain":"https://app.example.com"}}',
  preview: {
    pull_request_id: 16,
    compose: `services:
  app:
    build: .
    environment:
      - SERVICE_URL_APP_3000
      - NEW_IN_PR=\${NEW_IN_PR:-pr}
    volumes:
      - ./pr-config:/app/pr-config
  worker:
    image: busybox
    command: sleep infinity
`,
  },
});
add(
  "preview.volumes",
  `services:
  app:
    image: alpine
    volumes:
      - shared:/shared
      - nfsdata:/nfs
      - hostdir:/host
      - tmp:/tmp-volume
      - type: bind
        source: ./long
        target: /long
      - ./keep:/keep
volumes:
  shared:
    external: true
    name: team-shared
  nfsdata:
    driver: local
    driver_opts:
      type: nfs
      o: addr=10.0.0.5,rw
      device: ":/exports/data"
  hostdir:
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /srv/host-data
  tmp:
    driver_opts:
      type: tmpfs
      device: tmpfs
`,
  {
    fileStorages: [{ fs_path: "/data/coolify/applications/app0000000000000000000001/keep", mount_path: "/keep", is_directory: true, is_preview_suffix_enabled: false }],
    preview: { pull_request_id: 17 },
  },
);
add("preview.fqdn-declaration", `services:
  web:
    image: nginx:1.27-alpine
    environment:
      SERVICE_FQDN_WEB_80: /
`, { preview: { pull_request_id: 18 } });

// The server variants of emit.php for a selection: proxies' exact labels and a wildcard domain.
const out = { defaults, cases: [] };
for (const [id, value] of Object.entries(cases)) out.cases.push({ id, ...value });
for (const variant of ["traefik-exact", "caddy-exact", "wildcard"]) {
  for (const id of ["build-and-image", "fqdn-declaration", "service-names", "networks-and-labels", "user-domains", "settings-variants", "preview.basic"]) {
    out.cases.push({ id: `${variant}.${id}`, ...cases[id], server: variant });
  }
}
writeFileSync(process.argv[2] ?? "cases.json", `${JSON.stringify(out, null, 1)}\n`);
