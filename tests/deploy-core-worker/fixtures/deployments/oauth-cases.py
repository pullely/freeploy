#!/usr/bin/env python3
"""Writes the DP-176 runs into cases.json (replacing any earlier ones): an application whose source is a GitLab or Gitea
App (`oauthApp`, its `kind`). A connected App (an OAuth access and refresh token) clones over HTTPS with
`oauth2:<token>@` in the URL and the token's `-c url.….insteadOf` options (generateGitlabCloneToken() /
generateGiteaCloneToken(): the token refreshed first when it expires within a minute, through Http::fake()); an App
that is not connected clones over SSH with its own private key (gitlabAppPrivateKey() / giteaAppPrivateKey()), or, with
neither, as a public repository. Pull and merge requests fetch the provider's ref. A Docker Compose application's file
is read on the server the same way. The cases are data: Coolify's PHP decides every expectation.
Usage: python3 oauth-cases.py cases.json"""
import json, sys

path = sys.argv[1]
doc = json.load(open(path))
doc['runs'] = [r for r in doc['runs'] if not r['id'].startswith('oauth.')]
# The throwaway ed25519 test key of the deploy key runs (it protects nothing).
KEY = next(r['deployKey'] for r in doc['runs'] if r['id'].startswith('deploykey.') and 'deployKey' in r)

SHA = '4a3c2b1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b'
DEP = 'dep0000000000000000000001'
DOCKERFILE = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]\n'
BASE = {'docker_registry_image_name': None, 'docker_registry_image_tag': None,
        'git_repository': 'acme/app', 'git_branch': 'main', 'ports_exposes': '3000', 'build_pack': 'dockerfile'}
LS = {'match': 'ls-remote', 'output': SHA + '\trefs/heads/main\n'}
CAT = {'match': 'cat /artifacts/' + DEP + '/Dockerfile', 'output': DOCKERFILE}
FAR = 4102444800  # 2100-01-01: the token does not expire
GITLAB = {'kind': 'gitlab', 'name': 'gitlab', 'api_url': 'https://gitlab.example.com/api/v4', 'html_url': 'https://gitlab.example.com',
          'custom_user': 'git', 'custom_port': 22, 'app_id': 1, 'app_secret': 'app-secret', 'client_id': 'client-id', 'client_secret': 'client-secret',
          'redirect_uri': 'https://coolify.example.com/webhooks/source/gitlab/redirect',
          'access_token': 'glpat-Access/Token+1', 'refresh_token': 'refresh-1', 'expires_at': FAR}
GITEA = {'kind': 'gitea', 'name': 'gitea', 'api_url': 'https://git.example.com:3000/forge/api/v1', 'html_url': 'https://git.example.com:3000/forge',
         'custom_user': 'git', 'custom_port': 2222, 'client_id': 'client-id', 'client_secret': 'client-secret',
         'redirect_uri': 'https://coolify.example.com/webhooks/source/gitea/redirect',
         'access_token': 'gitea-access-1', 'refresh_token': 'gitea-refresh-1', 'expires_at': FAR}


def run(id, about, app, application=None, settings=None, responses=None, ls=LS, **extra):
    case = {'id': 'oauth.' + id, 'about': 'a GitLab or Gitea App: ' + about, 'oauthApp': app,
            'application': {**BASE, **(application or {})}, 'responses': (responses or []) + [ls, CAT]}
    if settings:
        case['settings'] = settings
    case.update(extra)
    doc['runs'].append(case)


run('gitlab', 'a connected GitLab App, its access token in the clone URL and the -c options', GITLAB)
run('gitlab.no-submodules', 'a connected GitLab App, a pinned commit, no shallow clone, no submodules, no Git LFS', GITLAB,
    application={'git_commit_sha': '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'},
    settings={'is_git_shallow_clone_enabled': False, 'is_git_submodules_enabled': False, 'is_git_lfs_enabled': False})
run('gitlab.refresh', 'a connected GitLab App whose token expired: refreshed, stored, then used', {**GITLAB, 'expires_at': 1},
    github=[{'match': r'^POST https://gitlab\.example\.com/oauth/token$', 'body': {'access_token': 'glpat-Refreshed', 'refresh_token': 'refresh-2', 'expires_in': 7200}}])
run('gitlab.refresh-fails', 'a connected GitLab App whose token refresh is refused', {**GITLAB, 'expires_at': 1},
    github=[{'match': r'^POST https://gitlab\.example\.com/oauth/token$', 'status': 400, 'body': {'error': 'invalid_grant', 'error_description': 'The provided authorization grant is invalid.'}}])
run('gitea', 'a connected Gitea App under a sub-path with a port', GITEA)
run('gitlab.preview', 'a merge request of a connected GitLab App', GITLAB,
    preview={'pull_request_id': 7, 'pull_request_html_url': 'https://gitlab.example.com/acme/app/-/merge_requests/7', 'git_type': 'gitlab'},
    deployment={'deployment_uuid': DEP, 'pull_request_id': 7, 'git_type': 'gitlab'},
    ls={'match': 'ls-remote', 'output': '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d\trefs/merge-requests/7/head\n'})
run('gitea.preview', 'a pull request of a connected Gitea App', GITEA,
    preview={'pull_request_id': 7, 'pull_request_html_url': 'https://git.example.com:3000/forge/acme/app/pulls/7', 'git_type': 'gitea'},
    deployment={'deployment_uuid': DEP, 'pull_request_id': 7, 'git_type': 'gitea'},
    ls={'match': 'ls-remote', 'output': '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d\trefs/pull/7/head\n'})
run('gitlab.key', 'a GitLab App that is not connected, with its own SSH key and port', {**GITLAB, 'access_token': None, 'refresh_token': None, 'expires_at': None, 'custom_port': 2222, 'privateKey': KEY},
    application={'git_repository': 'git@gitlab.example.com:acme/app.git'})
run('gitea.key.preview', 'a pull request of a Gitea App that is not connected, with its own SSH key', {**GITEA, 'access_token': None, 'refresh_token': None, 'expires_at': None, 'privateKey': KEY},
    application={'git_repository': 'git@git.example.com:acme/app.git'},
    preview={'pull_request_id': 7, 'pull_request_html_url': 'https://git.example.com:3000/forge/acme/app/pulls/7', 'git_type': 'gitea'},
    deployment={'deployment_uuid': DEP, 'pull_request_id': 7, 'git_type': 'gitea'},
    ls={'match': 'ls-remote', 'output': '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d\trefs/pull/7/head\n'})
run('gitlab.public', 'a GitLab App that is neither connected nor has a key: a public repository by its URL', {**GITLAB, 'access_token': None, 'refresh_token': None, 'expires_at': None},
    application={'git_repository': 'https://gitlab.example.com/acme/app.git'})
run('gitlab.clone-fails', 'a connected GitLab App whose clone fails, its answer naming the URL with the token', GITLAB, responses=[
    {'match': ' clone ', 'errorOutput': "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://oauth2:glpat-Access%2FToken%2B1@gitlab.example.com/acme/app.git/'\n", 'exitCode': 128},
])

COMPOSE = {'build_pack': 'dockercompose', 'fqdn': None, 'docker_compose_location': '/docker-compose.yaml', 'base_directory': '/'}
COMPOSE_FILE = 'services:\n  web:\n    build: .\n    environment:\n      - SERVICE_URL_WEB_3000\n'
run('gitlab.dockercompose', 'a Docker Compose application of a connected GitLab App, its file read on the server', GITLAB,
    application=COMPOSE, responses=[{'match': 'ls-tree HEAD', 'output': COMPOSE_FILE}])
run('gitea.key.dockercompose', 'a Docker Compose application of a Gitea App with its own SSH key, its file read on the server', {**GITEA, 'access_token': None, 'refresh_token': None, 'expires_at': None, 'privateKey': KEY},
    application={**COMPOSE, 'git_repository': 'git@git.example.com:acme/app.git'}, responses=[{'match': 'ls-tree HEAD', 'output': COMPOSE_FILE}])

json.dump(doc, open(path, 'w'), indent=2, ensure_ascii=False)
open(path, 'a').write('\n')
