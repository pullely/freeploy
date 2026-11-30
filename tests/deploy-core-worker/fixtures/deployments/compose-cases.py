#!/usr/bin/env python3
"""Writes the DP-136 Docker Compose runs into cases.json (replacing any earlier ones): a Compose application from a
public repository, its file read from the repository on the server (Application::loadComposeFile), parsed, built and
started with `docker compose up -d`. DP-138: also from a private repository, through a GitHub App (the installation token
in the URL the server reads) and with a deploy key (written to a file on the server, removed when the script exits).
The cases are data: Coolify's PHP decides every expectation.
Usage: python3 compose-cases.py cases.json"""
import json, os, sys

path = sys.argv[1]
doc = json.load(open(path))
doc['runs'] = [r for r in doc['runs'] if not r['id'].startswith('dockercompose.')]

SHA = '4a3c2b1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b'
DEP = 'dep0000000000000000000001'
APP = 'app0000000000000000000001'
A = '/artifacts/' + DEP
LS = {'match': 'ls-remote', 'output': SHA + '\trefs/heads/main\n'}
BASE = {'docker_registry_image_name': None, 'docker_registry_image_tag': None, 'source_id': 0, 'source_type': 'App\\Models\\GithubApp',
        'git_repository': 'coollabsio/coolify-examples', 'git_branch': 'main', 'ports_exposes': '3000', 'build_pack': 'dockercompose', 'fqdn': None,
        'docker_compose_location': '/docker-compose.yaml', 'base_directory': '/'}


def read(compose):
    """What the server answers when the Compose file is read from the Git objects."""
    return {'match': 'ls-tree HEAD', 'output': compose}


BUILT = """services:
  web:
    build: .
    environment:
      - SERVICE_URL_WEB_3000
      - GREETING=${GREETING:-hello}
  cache:
    image: redis:7-alpine
    volumes:
      - cache-data:/data
volumes:
  cache-data:
"""
IMAGES = """services:
  whoami:
    image: traefik/whoami:v1.10
    environment:
      SERVICE_FQDN_WHOAMI_80: /
      DATABASE_URL: postgres://app:${SERVICE_PASSWORD_DB}@db:5432/app
    depends_on:
      - db
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_PASSWORD: ${SERVICE_PASSWORD_DB}
      POSTGRES_USER: app
    volumes:
      - db-data:/var/lib/postgresql/data
volumes:
  db-data:
"""
ARGS = """services:
  api:
    build:
      context: ./api
      dockerfile: Dockerfile
    env_file:
      - ./api/.env.defaults
      - ./missing.env
    environment:
      - API_TOKEN=${API_TOKEN}
      - SERVICE_URL_API_8080
  worker:
    build:
      context: ./worker
      dockerfile_inline: |
        FROM alpine
"""
API_DOCKERFILE = 'FROM node:22-alpine AS build\nARG API_TOKEN\nRUN npm ci\nFROM node:22-alpine\nCOPY --from=build /app /app\nCMD ["node", "/app/server.js"]\n'

runs = [
    {
        'id': 'dockercompose.first',
        'about': 'a Docker Compose application from a public repository: one built service and one image, deployed for the first time',
        'application': dict(BASE),
        'responses': [LS, read(BUILT)],
    },
    {
        'id': 'dockercompose.images',
        'about': 'a Compose application of images only: a domain declared with SERVICE_FQDN_, a generated password, a named volume',
        'application': dict(BASE),
        'responses': [LS, read(IMAGES)],
    },
    {
        'id': 'dockercompose.running',
        'about': 'a Compose application that runs: its old containers are stopped and removed before the new ones start',
        'application': dict(BASE),
        'responses': [
            LS,
            read(IMAGES),
            {'match': 'docker ps -a --filter', 'output': '{"ID":"old1","Names":"whoami-' + APP + '-20261119T090000","State":"running","Labels":"coolify.managed=true,coolify.pullRequestId=0","Image":"traefik/whoami:v1.10"}\n'},
        ],
    },
    {
        'id': 'dockercompose.args',
        'about': 'build-time variables: ARG lines added to a service Dockerfile, an inline Dockerfile skipped, env files of the repository',
        'application': dict(BASE),
        'variables': [{'key': 'API_TOKEN', 'value': 'secret-token'}, {'key': 'PUBLIC_NAME', 'value': 'demo', 'is_runtime': True, 'is_buildtime': True}],
        'responses': [
            LS,
            read(ARGS),
            {'match': 'readlink -f', 'output': 'api/.env.defaults\n'},
            {'match': 'realpath', 'output': A + '/api/Dockerfile'},
            {'match': 'cat ' + "'" + A + '/api/Dockerfile' + "'", 'output': API_DOCKERFILE},
        ],
    },
    {
        'id': 'dockercompose.build-fails',
        'about': 'the build of a service fails: the deployment fails with the error of docker compose',
        'application': dict(BASE),
        'responses': [LS, read(BUILT), {'match': 'build --pull', 'errorOutput': 'failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1\n', 'exitCode': 1}],
    },
    {
        'id': 'dockercompose.missing',
        'about': 'the Compose file is not in the repository',
        'application': dict(BASE),
        'responses': [LS, {'match': 'ls-tree HEAD', 'errorOutput': 'No such file\n', 'exitCode': 1}],
    },
    {
        'id': 'dockercompose.unsafe',
        'about': 'a Compose file that Coolify refuses to load: a service name with a shell metacharacter',
        'application': dict(BASE),
        'responses': [LS, read('services:\n  "web;id":\n    image: nginx\n')],
    },
    {
        'id': 'dockercompose.no-repository',
        'about': 'the server cannot read the repository',
        'application': dict(BASE),
        # The server's ls-remote (no GIT_SSH_COMMAND, the URL quoted once) fails; the helper container's answered.
        'responses': [{'match': "git ls-remote -- 'https", 'errorOutput': "remote: Repository not found.\nfatal: repository 'https://github.com/coollabsio/coolify-examples/' not found\n", 'exitCode': 128}, LS],
    },
]

# ── DP-138: a private repository ──
# Test keys only (the App's is ../sources' RSA test key; the deploy key private-cases.py's throwaway ed25519 key).
here = os.path.dirname(os.path.abspath(__file__))
APP_KEY = next(f['args']['privateKey'] for f in json.load(open(os.path.join(here, '../sources/cases.json')))['functions'] if f['id'] == 'jwt.pkcs1')
DEPLOY_KEY = """-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz
c2gtZWQyNTUxOQAAACBRA7i5Th4DYoMYywfRDk10fl6bFLmcOGrLMWcfqQlcmAAA
AIiu9QcRrvUHEQAAAAtzc2gtZWQyNTUxOQAAACBRA7i5Th4DYoMYywfRDk10fl6b
FLmcOGrLMWcfqQlcmAAAAECTSD2qxDZ3IU4JVXJlawhcd/Ksr92kiYe8qKs4xqk/
pFEDuLlOHgNigxjLB9EOTXR+XpsUuZw4assxZx+pCVyYAAAAAAECAwQF
-----END OPENSSH PRIVATE KEY-----"""
GITHUB_APP = {'name': 'freeploy-test', 'organization': 'acme', 'api_url': 'https://api.github.com', 'html_url': 'https://github.com', 'custom_user': 'git', 'custom_port': 22,
              'app_id': 4242, 'installation_id': 777, 'is_public': False, 'privateKey': APP_KEY}
TOKEN = {'match': r'^POST https://api\.github\.com/app/installations/777/access_tokens$', 'status': 201, 'body': {'token': 'ghs_TestInstallationToken0123456789'}}
REPO = {'match': r'^GET https://api\.github\.com/repos/acme/private-compose$', 'body': {'id': 987655, 'full_name': 'acme/private-compose'}}
PINNED = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c'
KNOWN = 'git.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
NOT_THERE = {'match': 'clone --quiet', 'errorOutput': "ERROR: Repository not found.\nfatal: repository 'acme/private-compose' does not exist\n", 'exitCode': 128}

GH = dict(BASE, git_repository='acme/private-compose')
DK = dict(BASE, git_repository='git@github.com:acme/private-compose.git', source_id=None, source_type=None)
private = [
    ('ghapp.first', 'a Compose application from a private repository through a GitHub App: the token in the URL the server reads', GH, None, [LS, read(BUILT)]),
    ('ghapp.pinned', 'a GitHub App and a pinned commit: fetched with the token\'s -c options', dict(GH, git_commit_sha=PINNED), None, [LS, read(IMAGES)]),
    ('ghapp.no-submodules', 'a GitHub App without submodules or a shallow clone', GH, {'is_git_submodules_enabled': False, 'is_git_shallow_clone_enabled': False}, [LS, read(IMAGES)]),
    ('ghapp.no-repository', 'the server cannot read the repository with the token', GH, None, [{'match': "git ls-remote -- 'https://x-access-token", 'errorOutput': "remote: Repository not found.\nfatal: repository 'https://github.com/acme/private-compose/' not found\n", 'exitCode': 128}, LS]),
    ('ghapp.not-there', 'the clone on the server says the repository does not exist', GH, None, [LS, NOT_THERE]),
    ('deploykey.first', 'a Compose application from a private repository with a deploy key: the key written on the server and removed', DK, None, [LS, read(BUILT)]),
    ('deploykey.pinned', 'a deploy key and a pinned commit', dict(DK, git_commit_sha=PINNED), None, [LS, read(IMAGES)]),
    ('deploykey.ssh-port', 'a deploy key and an ssh:// URL with its own port', dict(DK, git_repository='ssh://git@git.example.com:2222/acme/private-compose.git'), None, [LS, read(IMAGES)]),
    ('deploykey.known-hosts', 'a deploy key and a host key the application saved', dict(DK, git_repository='git@git.example.com:acme/private-compose.git', git_ssh_known_hosts=KNOWN), {'is_git_submodules_enabled': False}, [LS, read(IMAGES)]),
    ('deploykey.not-there', 'the deploy key has no access: the repository does not exist for it', DK, None, [LS, NOT_THERE]),
    ('deploykey.no-repository', 'the server cannot read the repository with the deploy key', DK, None, [{'match': "ls-remote -- 'git@github.com", 'errorOutput': 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n', 'exitCode': 128}, LS]),
]
for suffix, about, app, settings, responses in private:
    c = {'id': 'dockercompose.' + suffix, 'about': about, 'application': {k: v for k, v in app.items() if v is not None or k not in ('source_id', 'source_type')}, 'responses': responses}
    if app.get('source_id', 0) is None:
        c['application']['source_id'] = None
        c['application']['source_type'] = None
    if settings:
        c['settings'] = settings
    if suffix.startswith('ghapp.'):
        c['githubApp'] = GITHUB_APP
        c['github'] = [TOKEN, REPO]
    else:
        c['deployKey'] = DEPLOY_KEY
    runs.append(c)

doc['runs'].extend(runs)
json.dump(doc, open(path, 'w'), indent=2, ensure_ascii=False)
open(path, 'a').write('\n')
