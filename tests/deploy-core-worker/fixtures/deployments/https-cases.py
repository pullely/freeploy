#!/usr/bin/env python3
"""Writes the DP-175 runs into cases.json (replacing any earlier ones): a repository on a custom Git host cloned by its
http(s) URL with HTTPS credentials (git_https_username, git_https_password). Coolify sends them as a Basic auth header in a
`git -c http.<origin>.extraHeader=…` option, only to the repository's host, on the ls-remote, the clone, and every later
git command (a pinned commit, submodules, Git LFS, a pull request's ref), and redacts the password and the header's value
from the log. A Docker Compose application's file is read on the server with the same option.
The cases are data: Coolify's PHP decides every expectation.
Usage: python3 https-cases.py cases.json"""
import json, sys

path = sys.argv[1]
doc = json.load(open(path))
doc['runs'] = [r for r in doc['runs'] if not r['id'].startswith('https.')]

SHA = '4a3c2b1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b'
DEP = 'dep0000000000000000000001'
DOCKERFILE = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]\n'
BASE = {'docker_registry_image_name': None, 'docker_registry_image_tag': None, 'source_id': None, 'source_type': None,
        'git_repository': 'https://git.example.com/acme/app.git', 'git_branch': 'main', 'ports_exposes': '3000', 'build_pack': 'dockerfile',
        'git_https_username': 'deploy', 'git_https_password': 's3cr3t-T0ken'}
LS = {'match': 'ls-remote', 'output': SHA + '\trefs/heads/main\n'}
CAT = {'match': 'cat /artifacts/' + DEP + '/Dockerfile', 'output': DOCKERFILE}


def run(id, about, application=None, settings=None, responses=None, **extra):
    case = {'id': 'https.' + id, 'about': 'HTTPS credentials: ' + about, 'application': {**BASE, **(application or {})}, 'responses': (responses or []) + [LS, CAT]}
    if settings:
        case['settings'] = settings
    case.update(extra)
    doc['runs'].append(case)


run('dockerfile', 'a Dockerfile in a private repository of a custom Git host, with a username and a token')
run('token-only', 'a token without a username, a pinned commit, no shallow clone, no submodules, no Git LFS',
    application={'git_https_username': None, 'git_https_password': 'glpat-Abc123', 'git_commit_sha': '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'},
    settings={'is_git_shallow_clone_enabled': False, 'is_git_submodules_enabled': False, 'is_git_lfs_enabled': False})
run('port', 'an http URL with a port, and a short commit fetched from a shallow clone',
    application={'git_repository': 'http://git.internal:3000/acme/app.git', 'git_commit_sha': '0a1b2c3'})
run('ssh-url', 'a password with an SSH URL: no header is sent, the password is still redacted',
    application={'git_repository': 'git@git.example.com:acme/app.git'})
run('nixpacks', 'a Nixpacks application', application={'build_pack': 'nixpacks'}, responses=[
    {'match': 'nixpacks plan', 'output': '{"providers": [], "buildImage": "ghcr.io/railwayapp/nixpacks:ubuntu-1745885067", "variables": {"CI": "true", "NIXPACKS_METADATA": "node", "NODE_ENV": "production", "NPM_CONFIG_PRODUCTION": "false"}, "phases": {"install": {"dependsOn": ["setup"], "cmds": ["npm ci"], "cacheDirectories": ["/root/.npm"]}, "setup": {"nixPkgs": ["nodejs_22", "npm-9_x"], "nixOverlays": [], "nixpkgsArchive": "ffeebf0acf3ae8b29f8c7049cd911b9636efd7e7"}}, "start": {"cmd": "npm run start"}}\n'},
    {'match': 'nixpacks detect', 'output': 'node\n'},
])
run('clone-fails', 'the Git host refuses the clone, and its answer names the token', responses=[
    {'match': 'clone', 'errorOutput': "remote: HTTP Basic: Access denied. The token s3cr3t-T0ken has expired.\nfatal: Authentication failed for 'https://git.example.com/acme/app.git/'\n", 'exitCode': 128},
])
run('ls-remote-fails', 'the Git host refuses the ls-remote', responses=[
    {'match': 'ls-remote', 'errorOutput': "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://git.example.com/acme/app.git/'\n", 'exitCode': 128},
])
run('preview.gitlab', 'a preview deployment of a GitLab merge request',
    application={'git_repository': 'https://gitlab.example.com/acme/app.git'},
    preview={'pull_request_id': 7, 'pull_request_html_url': 'https://gitlab.example.com/acme/app/-/merge_requests/7', 'git_type': 'gitlab'},
    deployment={'deployment_uuid': DEP, 'pull_request_id': 7, 'git_type': 'gitlab'},
    responses=[{'match': 'ls-remote', 'output': '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d\trefs/merge-requests/7/head\n'}])

COMPOSE = {'build_pack': 'dockercompose', 'fqdn': None, 'docker_compose_location': '/docker-compose.yaml', 'base_directory': '/'}
COMPOSE_FILE = 'services:\n  web:\n    build: .\n    environment:\n      - SERVICE_URL_WEB_3000\n'
run('dockercompose', 'a Docker Compose application: its file read on the server with the header',
    application=COMPOSE, responses=[{'match': 'ls-tree HEAD', 'output': COMPOSE_FILE}])
run('dockercompose.no-repository', 'a Docker Compose application whose repository the server cannot read',
    application=COMPOSE, responses=[{'match': "ls-remote -- 'https", 'errorOutput': "fatal: Authentication failed for 'https://git.example.com/acme/app.git/'\n", 'exitCode': 128}])

json.dump(doc, open(path, 'w'), indent=2, ensure_ascii=False)
open(path, 'a').write('\n')
