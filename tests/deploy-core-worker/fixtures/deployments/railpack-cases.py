#!/usr/bin/env python3
"""Writes the DP-177 runs into cases.json (replacing any earlier ones): a Railpack application (deploy_railpack_buildpack(),
build_railpack_image()) — buildx on the server and in the helper, the build variables (`railpack prepare --env`, the
`--secret` flags of `docker buildx build`, RAILPACK_INSTALL_CMD, RAILPACK_DEPLOY_APT_PACKAGES with Railpack's own `...`,
curl and wget), the repository's railpack.json made into .coolify/railpack.generated.json, the plan in the debug log
without its secrets, Railpack's BuildKit frontend on the coolify-railpack builder, a static site's output in the web
server's image, and the failures. The cases are data: Coolify's PHP decides every expectation.
Usage: python3 railpack-cases.py cases.json"""
import json, sys

path = sys.argv[1]
doc = json.load(open(path))
doc['runs'] = [r for r in doc['runs'] if not r['id'].startswith('railpack.')]

SHA = '4a3c2b1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b'
DEP = 'dep0000000000000000000001'
W = '/artifacts/' + DEP
BASE = {'docker_registry_image_name': None, 'docker_registry_image_tag': None, 'source_id': 0, 'source_type': 'App\\Models\\GithubApp',
        'git_repository': 'coollabsio/coolify-examples', 'git_branch': 'main', 'ports_exposes': '3000', 'build_pack': 'railpack'}
LS = {'match': 'ls-remote', 'output': SHA + '\trefs/heads/main\n'}
PLAN = json.dumps({'$schema': 'https://schema.railpack.com', 'caches': {'npm-install': {'directory': '/root/.npm', 'type': 'shared'}},
                   'steps': [{'name': 'install', 'commands': [{'cmd': 'npm ci'}], 'secrets': ['*']}, {'name': 'build', 'commands': [{'cmd': 'npm run build'}], 'secrets': ['*']}],
                   'deploy': {'base': {'image': 'ghcr.io/railwayapp/railpack-runtime:latest'}, 'startCommand': 'npm run start', 'aptPackages': ['curl', 'wget']},
                   'secrets': ['APP_NAME', 'COOLIFY_URL', 'RAILPACK_DEPLOY_APT_PACKAGES']}) + '\n'
PLAN_RESPONSE = {'match': 'cat /artifacts/railpack-plan.json', 'output': PLAN}
RUNNING = {'match': 'docker ps -a --filter', 'output': '{"ID":"old1","Names":"app0000000000000000000001-20261119T090000","State":"running","Labels":"coolify.managed=true,coolify.pullRequestId=0","Image":"app0000000000000000000001:old"}\n'}
VARIABLES = [
    {'key': 'APP_NAME', 'value': 'My App', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False},
    {'key': 'API_URL', 'value': '$COOLIFY_URL/api', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False},
    {'key': 'QUOTED', 'value': "it's literal", 'is_runtime': True, 'is_buildtime': True, 'is_literal': True, 'is_multiline': False},
    {'key': 'RUNTIME_ONLY', 'value': 'secret-at-runtime', 'is_runtime': True, 'is_buildtime': False, 'is_literal': False, 'is_multiline': False},
]


def run(id, about, application=None, settings=None, responses=None, variables=None, **extra):
    case = {'id': 'railpack.' + id, 'about': 'a Railpack application: ' + about, 'application': {**BASE, **(application or {})},
            'responses': (responses or []) + [LS, PLAN_RESPONSE]}
    if settings:
        case['settings'] = settings
    if variables is not None:
        case['variables'] = variables
    case.update(extra)
    doc['runs'].append(case)


run('first', 'built for the first time, with build-time, literal and runtime-only variables', variables=VARIABLES)
run('rolling', 'built, and a running container replaced by a rolling update', responses=[RUNNING], variables=VARIABLES[:1])
run('no-variables', 'without variables of its own, and without a domain', application={'fqdn': None})
run('commands', 'its own install, build and start commands, Railpack variables and apt packages',
    application={'install_command': 'pnpm install --frozen-lockfile', 'build_command': "pnpm run build --filter 'web'", 'start_command': 'node dist/server.js'},
    variables=[{'key': 'RAILPACK_NODE_VERSION', 'value': '22', 'is_runtime': False, 'is_buildtime': False, 'is_literal': False, 'is_multiline': False},
               {'key': 'RAILPACK_DEPLOY_APT_PACKAGES', 'value': ' ffmpeg  curl ', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False},
               {'key': 'NIXPACKS_NODE_VERSION', 'value': '20', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False},
               *VARIABLES[:1]])
run('apt-own-list', 'RAILPACK_DEPLOY_APT_PACKAGES that already keeps Railpack\'s packages',
    variables=[{'key': 'RAILPACK_DEPLOY_APT_PACKAGES', 'value': '... wget', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False}])
run('config', "the repository's railpack.json, made into the generated config",
    responses=[{'match': 'railpack.json && echo', 'output': 'exists\n'},
               {'match': 'cat ' + W + '/railpack.json', 'output': '{\n  "provider": "node",\n  "deploy": {"startCommand": "node /app/server.js", "variables": {"GREETING": "héllo"}},\n  "steps": [{"name": "build", "commands": ["npm run build"]}]\n}\n'}])
run('config.schema', "a railpack.json with its own $schema, under a base directory",
    application={'base_directory': '/apps/web'},
    responses=[{'match': 'railpack.json && echo', 'output': 'exists\n'},
               {'match': 'cat ' + W + '/apps/web/railpack.json', 'output': '{"$schema": "https://schema.railpack.com/v1", "provider": "node"}'}])
run('config.empty', 'an empty railpack.json: no generated config',
    responses=[{'match': 'railpack.json && echo', 'output': 'exists\n'}, {'match': 'cat ' + W + '/railpack.json', 'output': '{}\n'}])
run('config.invalid', 'a railpack.json that is no JSON',
    responses=[{'match': 'railpack.json && echo', 'output': 'exists\n'}, {'match': 'cat ' + W + '/railpack.json', 'output': '{"provider": node}\n'}])
run('config.scalar', 'a railpack.json that is a JSON string',
    responses=[{'match': 'railpack.json && echo', 'output': 'exists\n'}, {'match': 'cat ' + W + '/railpack.json', 'output': '"node"\n'}])
run('force', 'a forced rebuild: no cache', deployment={'force_rebuild': True}, variables=VARIABLES[:2])
run('dotted', 'a dotted name, and the Docker client\'s own variables kept out of the build',
    variables=[{'key': 'spring.profile', 'value': 'prod', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False},
               {'key': 'DOCKER_HOST', 'value': 'tcp://10.0.0.9:2375', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False},
               {'key': 'buildx_builder', 'value': 'other', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False},
               *VARIABLES[:1]])
run('secrets', 'build secrets on: the helper gets the variables, but not the Docker client\'s own',
    settings={'use_build_secrets': True},
    variables=[{'key': 'DOCKER_CONFIG', 'value': '/tmp/docker', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False}, *VARIABLES[:2]])
run('static', 'built, and its output served as a static site', application={'publish_directory': 'dist/'}, settings={'is_static': True}, variables=VARIABLES[:1])
run('static.spa', 'a single page application without a publish directory', settings={'is_static': True, 'is_spa': True})
run('static.unsupported-image', 'a static site whose web server image is not supported',
    application={'static_image': 'nginx:1.27-alpine'}, settings={'is_static': True})
run('no-buildx', 'the server has no buildx: the build fails',
    responses=[{'match': "docker buildx version >/dev/null 2>&1 && echo 'available'", 'output': 'not-available\n'},
               {'match': 'docker build --help', 'output': 'supported\n'}])
run('helper-no-buildx', 'the helper has no buildx: the build fails',
    responses=[{'match': 'DOCKER_CONFIG=/root/.docker docker buildx version', 'output': 'not-available\n'}])
run('prepare-fails', '`railpack prepare` fails',
    responses=[{'match': 'railpack prepare', 'errorOutput': 'Error: no provider matched the app\n', 'exitCode': 1}])
run('build-fails', 'the build fails', responses=[{'match': 'bash /artifacts/build.sh', 'errorOutput': 'ERROR: failed to solve: process "npm run build" did not complete successfully: exit code: 1\n', 'exitCode': 1}], variables=VARIABLES[:1])
run('plan-not-json', 'a plan that is no JSON is not logged', responses=[{'match': 'cat /artifacts/railpack-plan.json', 'output': 'not json\n'}])
run('vault', 'a remote secret reference without a secret manager',
    variables=[{'key': 'TOKEN', 'value': '{{vault.TOKEN}}', 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False}])
run('preview', 'a pull request of the public GitHub source',
    preview={'pull_request_id': 7, 'pull_request_html_url': 'https://github.com/coollabsio/coolify-examples/pull/7'},
    deployment={'deployment_uuid': DEP, 'pull_request_id': 7, 'git_type': 'github'},
    responses=[{'match': 'ls-remote', 'output': '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d\trefs/pull/7/head\n'}], variables=VARIABLES[:2])
run('buildserver', 'built on a build server (DP-156), pushed to the registry and started on the application\'s server',
    application={'docker_registry_image_name': 'ghcr.io/acme/app'}, settings={'is_build_server_enabled': True},
    buildServers=[{'name': 'builder', 'ip': '10.0.0.9', 'user': 'root', 'port': 22}], variables=VARIABLES[:1])
run('buildserver.static', 'a static site built on a build server', application={'docker_registry_image_name': 'ghcr.io/acme/app', 'publish_directory': 'dist'},
    settings={'is_build_server_enabled': True, 'is_static': True}, buildServers=[{'name': 'builder', 'ip': '10.0.0.9', 'user': 'root', 'port': 22}])
run('image-exists', 'the image of the commit exists, and the last deployment stored no configuration: it is built again',
    responses=[{'match': 'docker images -q', 'output': 'sha256:1f2e3d4c5b6a\n'}, RUNNING])

json.dump(doc, open(path, 'w'), indent=2, ensure_ascii=False)
open(path, 'a').write('\n')
