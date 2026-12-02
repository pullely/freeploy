#!/usr/bin/env python3
"""Writes the DP-143 preview deployment runs into cases.json (replacing any earlier ones): the deployment of a pull
request (pull_request_id) of a Docker image, a Dockerfile, a Nixpacks and a static site application, from a public
repository, through a GitHub App and with a deploy key — its preview (ApplicationPreview) and preview variables. The
cases are data: Coolify's PHP decides every expectation.
Usage: python3 preview-cases.py cases.json"""
import json, sys

path = sys.argv[1]
doc = json.load(open(path))
doc['runs'] = [r for r in doc['runs'] if not r['id'].startswith('preview.')]
ghapp = next(r for r in doc['runs'] if r['id'].startswith('ghapp.') and 'githubApp' in r)
deploykey = next(r for r in doc['runs'] if r['id'].startswith('deploykey.') and 'deployKey' in r)

SHA = '4a3c2b1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b'
PR_SHA = '9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d'
DEP = 'dep0000000000000000000001'
APP = 'app0000000000000000000001'
A = '/artifacts/' + DEP
PR = 7
REPO = {'docker_registry_image_name': None, 'docker_registry_image_tag': None, 'source_id': 0, 'source_type': 'App\\Models\\GithubApp',
        'git_repository': 'coollabsio/coolify-examples', 'git_branch': 'main', 'ports_exposes': '3000'}
D = dict(REPO, build_pack='dockerfile')
N = dict(REPO, build_pack='nixpacks')
S = dict(REPO, build_pack='static', ports_exposes='80')
DOCKERFILE = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]\n'
LS = {'match': 'ls-remote', 'output': PR_SHA + '\trefs/pull/7/head\n'}
DF = {'match': 'cat ' + A + '/Dockerfile', 'output': DOCKERFILE}
PLAN = json.dumps({'providers': [], 'buildImage': 'ghcr.io/railwayapp/nixpacks:ubuntu-1745885067',
                   'variables': {'CI': 'true', 'NIXPACKS_METADATA': 'node', 'NODE_ENV': 'production', 'NPM_CONFIG_PRODUCTION': 'false'},
                   'phases': {'build': {'dependsOn': ['install'], 'cmds': ['npm run build'], 'cacheDirectories': ['node_modules/.cache']},
                              'install': {'dependsOn': ['setup'], 'cmds': ['npm ci'], 'cacheDirectories': ['/root/.npm']},
                              'setup': {'nixPkgs': ['nodejs_22', 'npm-9_x'], 'nixOverlays': [], 'nixpkgsArchive': 'ffeebf0acf3ae8b29f8c7049cd911b9636efd7e7'}},
                   'start': {'cmd': 'npm run start'}}) + '\n'
NIXDF = 'FROM ghcr.io/railwayapp/nixpacks:ubuntu-1745885067\n\nENTRYPOINT ["/bin/bash", "-l", "-c"]\nWORKDIR /app/\n\nCOPY . /app\n\nCMD ["npm run start"]\n'
NIX = [{'match': 'cat ' + A + '/.nixpacks/Dockerfile', 'output': NIXDF}, {'match': 'nixpacks plan', 'output': PLAN}, {'match': 'nixpacks detect', 'output': 'node\n'}]
OLD_LINE = '{"ID":"old7","Names":"' + APP + '-pr-7","State":"running","Labels":"coolify.managed=true,coolify.pullRequestId=7","Image":"' + APP + ':pr-7-old"}\n'
MAIN_LINE = '{"ID":"main1","Names":"' + APP + '-20261119T090000","State":"running","Labels":"coolify.managed=true,coolify.pullRequestId=0","Image":"' + APP + ':main"}\n'
OLD = {'match': 'docker ps -a --filter', 'output': MAIN_LINE + OLD_LINE}
HEALTH = {'health_check_enabled': True, 'health_check_interval': 2, 'health_check_start_period': 1, 'health_check_retries': 3}
PREVIEW = {'pull_request_id': PR, 'pull_request_html_url': 'https://github.com/coollabsio/coolify-examples/pull/7', 'git_type': 'github'}


def V(key, value, **flags):
    v = {'key': key, 'value': value, 'is_runtime': True, 'is_buildtime': True, 'is_literal': False, 'is_multiline': False}
    v.update(flags)
    return v


VARS = [V('APP_NAME', 'My App'), V('DATABASE_URL', 'postgres://prod'), V('RUNTIME_ONLY', 'at-runtime', is_buildtime=False), V('BUILD_ONLY', 'at-build', is_runtime=False)]
runs = []


def case(id, about, app, responses=None, preview=None, deployment=None, **more):
    c = {'id': 'preview.' + id, 'about': 'a preview deployment: ' + about, 'application': app, 'preview': dict(PREVIEW, **(preview or {})),
         'deployment': dict({'deployment_uuid': DEP, 'pull_request_id': PR, 'git_type': 'github'}, **(deployment or {}))}
    if responses:
        c['responses'] = responses
    c.update(more)
    runs.append(c)


for pack, app, extra in [('dockerfile', D, [DF]), ('nixpacks', N, NIX), ('static', S, [])]:
    case(pack + '.first', f'the first deployment of a pull request of a {pack} application', app, [LS] + extra)
    case(pack + '.rolling', f'a {pack} preview over its running container', app, [LS, OLD] + extra)
    case(pack + '.vars', f'a {pack} preview with preview variables', app, [LS] + extra, variables=VARS, previewVariables=[V('DATABASE_URL', 'postgres://preview'), V('PREVIEW_ONLY', 'only-in-preview')])
    case(pack + '.fails', f'the build of a {pack} preview fails', app, [LS, OLD, {'match': 'bash /artifacts/build.sh', 'errorOutput': 'ERROR: failed to build\n', 'exitCode': 1}, {'match': 'nixpacks build', 'errorOutput': 'ERROR: failed to build\n', 'exitCode': 1}] + extra)

case('dockerfile.commit', 'a pull request deployed at its head commit', D, [DF], deployment={'commit': PR_SHA})
case('dockerfile.health', 'a preview whose health check passes', dict(D, **HEALTH), [LS, {'match': 'docker ps -a --filter', 'sequence': [{'output': MAIN_LINE + OLD_LINE}, {'output': MAIN_LINE + OLD_LINE}]}, DF])
case('dockerfile.unhealthy', 'a preview whose new container is unhealthy', dict(D, **HEALTH), [LS, OLD, DF, {'match': 'State.Health.Status', 'output': '"unhealthy"\n'}, {'match': 'docker logs -n 100', 'output': 'Error: listen EADDRINUSE\n'}])
case('dockerfile.domain', 'the preview keeps the domain it has', D, [LS, DF], preview={'fqdn': 'https://pr7.preview.example.org'})
case('dockerfile.template', 'the preview domain from the application\'s template', dict(D, preview_url_template='pr-{{pr_id}}-preview.{{domain}}', fqdn='https://app.example.com:8443'), [LS, DF])
case('dockerfile.no-domain', 'an application without a domain: the preview has none', dict(D, fqdn=None), [LS, DF])
case('dockerfile.storages', 'a preview gets its own volumes', D, [LS, DF], persistentStorages=[{'name': APP + '-data', 'mount_path': '/data'}, {'name': 'shared-files', 'mount_path': '/shared', 'host_path': '/srv/shared'}])
case('dockerfile.ports', 'a preview maps no ports, and keeps the custom labels that route nothing', dict(D, ports_mappings='8080:3000', custom_labels='traefik.enable=true\ncom.example.team=web\ncoolify.extra=x'), [LS, DF])
case('dockerfile.consistent', 'a preview with consistent container names', D, [LS, OLD, DF], settings={'is_consistent_container_name_enabled': True})
case('dockerfile.public', 'public pull request deployments: the preview gets only the preview values that were changed', D, [LS, DF], settings={'is_pr_deployments_public_enabled': True}, variables=VARS, previewVariables=[V('DATABASE_URL', 'postgres://preview')])
case('dockerfile.public.keeps', 'public pull request deployments, and a preview from before that keeps the production values', D, [LS, DF], settings={'is_pr_deployments_public_enabled': True}, variables=VARS, preview={'keeps_production_values': True})
case('dockerfile.registry', 'a preview of an application with a registry image', dict(D, docker_registry_image_name='ghcr.io/acme/app', docker_registry_image_tag='stable'), [LS, DF])
case('dockerfile.force', 'a forced rebuild of a preview', D, [LS, DF], deployment={'force_rebuild': True})
case('dockerfile.post-command', 'a preview runs the post-deployment command', dict(D, post_deployment_command='php artisan migrate'), [LS, {'match': 'docker ps -a --filter', 'sequence': [{'output': ''}, {'output': '{"ID":"new7","Names":"' + APP + '-pr-7","State":"running","Labels":"coolify.managed=true,coolify.pullRequestId=7","Image":"x"}\n'}]}, DF])

# A Docker image application: its preview's image tag.
I = {'build_pack': 'dockerimage', 'docker_registry_image_name': 'nginx', 'docker_registry_image_tag': '1.27', 'ports_exposes': '80', 'fqdn': 'https://app.example.com'}
case('dockerimage.first', 'a Docker image application\'s preview', I, [])
case('dockerimage.tag', 'a Docker image preview with its own tag', I, [], preview={'docker_registry_image_tag': 'pr-7'})
case('dockerimage.deployment-tag', 'a Docker image preview deployed with a tag', I, [], deployment={'docker_registry_image_tag': '1.28-alpine'})
case('dockerimage.rolling', 'a Docker image preview over its running container', I, [OLD])

# The pull request as the Previews page deploys it: the preview's git type, which is none for a preview added by hand.
case('dockerfile.manual', 'a preview added by hand: no git type, so the head is read as pull/<id>/head and the base branch is built', D, [{'match': 'ls-remote', 'output': ''}, DF], preview={'git_type': None}, deployment={'git_type': None})
O = dict(D, source_id=None, source_type=None, git_repository='https://github.com/coollabsio/coolify-examples')
case('dockerfile.other', 'a repository without a source: the pull request is fetched with the server\'s key', O, [LS, DF])
case('dockerfile.other.manual', 'a repository without a source, added by hand: nothing is fetched', O, [{'match': 'ls-remote', 'output': ''}, DF], preview={'git_type': None}, deployment={'git_type': None})
case('dockerfile.no-submodules', 'a pull request of a repository without submodules and Git LFS', D, [LS, DF], settings={'is_git_submodules_enabled': False, 'is_git_lfs_enabled': False})
case('dockerfile.labels-off', 'readonly labels off and no custom labels: the preview has its own labels', D, [LS, DF], settings={'is_container_label_readonly_enabled': False})
case('dockerfile.internal-name', 'a consistent container name with a custom internal name', D, [LS, DF], settings={'is_consistent_container_name_enabled': True, 'custom_internal_name': 'web'})
case('dockerfile.storages.no-suffix', 'a volume without the preview suffix is shared with production', D, [LS, DF], persistentStorages=[{'name': APP + '-data', 'mount_path': '/data', 'is_preview_suffix_enabled': False}, {'name': APP + '-cache', 'mount_path': '/cache'}])
case('dockerfile.vars.sorted', 'preview variables sorted by name, one of them only at runtime', D, [LS, DF], settings={'is_env_sorting_enabled': True}, variables=VARS, previewVariables=[V('ZED', 'last'), V('ALPHA', 'first', is_buildtime=False)])
case('dockerfile.secrets', 'build secrets of a preview', D, [LS, DF, {'match': "grep -q 'secret'", 'output': 'supported\n'}], settings={'use_build_secrets': True}, variables=VARS, previewVariables=[V('DATABASE_URL', 'postgres://preview')])
case('static.public', 'a public static site preview: the production values stay out of the build', S, [LS], settings={'is_pr_deployments_public_enabled': True}, variables=VARS, previewVariables=[V('APP_NAME', 'Preview App')])
case('nixpacks.public', 'a public Nixpacks preview', N, [LS] + NIX, settings={'is_pr_deployments_public_enabled': True}, variables=VARS + [V('NIXPACKS_APT_PKGS', 'ffmpeg')])
case('nixpacks.no-preview-vars', 'a preview without preview variables of its own: the production runtime variables are not passed', N, [LS] + NIX, variables=VARS, previewVariables=[V('APP_NAME', 'x', is_runtime=False)])
case('dockerimage.vars', 'a Docker image preview with preview variables and no ports', dict(I, ports_exposes=None), [], variables=VARS, previewVariables=[V('DATABASE_URL', 'postgres://preview')])
case('deploykey.manual', 'a deploy key\'s pull request added by hand: nothing is fetched', dict(D, git_repository='git@github.com:acme/private-app.git', source_id=None, source_type=None), [{'match': 'ls-remote', 'output': ''}, DF], deployKey=deploykey['deployKey'], preview={'git_type': None}, deployment={'git_type': None})

# A private repository.
gh = {k: ghapp[k] for k in ('githubApp', 'github')}
case('ghapp.first', 'a GitHub App\'s pull request', dict(D, git_repository='acme/private-app', source_id=None, source_type=None), [LS, DF], **gh)
case('ghapp.fails', 'a GitHub App\'s pull request whose build fails', dict(D, git_repository='acme/private-app', source_id=None, source_type=None), [LS, DF, {'match': 'bash /artifacts/build.sh', 'errorOutput': 'ERROR: failed to build\n', 'exitCode': 1}], **gh)
case('deploykey.first', 'a pull request cloned with a deploy key', dict(D, git_repository='git@github.com:acme/private-app.git', source_id=None, source_type=None), [LS, DF], deployKey=deploykey['deployKey'])

# DP-153: GitLab, Gitea and Bitbucket repositories (no source): a merge request's merge-requests/<id>/head, a Gitea pull
# request's pull/<id>/head, and a Bitbucket pull request's commit (Bitbucket has no pull request refs over git) — by
# URL, and with a deploy key. A Bitbucket redeploy without a commit builds the latest earlier deployment's commit.
GL_LS = {'match': 'ls-remote', 'output': PR_SHA + '\trefs/merge-requests/7/head\n'}
BB = 'abcdef123456'
for host, url, key_url, git_type, ls in [
    ('gitlab', 'https://gitlab.com/acme/app.git', 'git@gitlab.com:acme/app.git', 'gitlab', GL_LS),
    ('gitea', 'https://gitea.example.com/acme/app.git', 'git@gitea.example.com:acme/app.git', 'gitea', LS),
]:
    hosted = {'preview': {'git_type': git_type, 'pull_request_html_url': url.removesuffix('.git') + '/pull/7'}, 'deployment': {'git_type': git_type}}
    case(host + '.other', f'a {host} pull request of a repository by its URL', dict(D, source_id=None, source_type=None, git_repository=url), [ls, DF], **hosted)
    case(host + '.deploykey', f'a {host} pull request cloned with a deploy key', dict(D, source_id=None, source_type=None, git_repository=key_url), [ls, DF], deployKey=deploykey['deployKey'], **hosted)
BB_HOSTED = {'preview': {'git_type': 'bitbucket', 'pull_request_html_url': 'https://bitbucket.org/acme/app/pull-requests/7'}}
case('bitbucket.other', 'a Bitbucket pull request by its URL: its commit is checked out', dict(D, source_id=None, source_type=None, git_repository='https://bitbucket.org/acme/app.git'), [{'match': 'ls-remote', 'output': ''}, DF], deployment={'git_type': 'bitbucket', 'commit': BB}, **BB_HOSTED)
case('bitbucket.deploykey', 'a Bitbucket pull request cloned with a deploy key', dict(D, source_id=None, source_type=None, git_repository='git@bitbucket.org:acme/app.git'), [{'match': 'ls-remote', 'output': ''}, DF], deployKey=deploykey['deployKey'], deployment={'git_type': 'bitbucket', 'commit': BB}, **BB_HOSTED)
case('bitbucket.redeploy', 'a Bitbucket pull request redeployed without a commit: the latest earlier deployment\'s', dict(D, source_id=None, source_type=None, git_repository='https://bitbucket.org/acme/app.git'), [{'match': 'ls-remote', 'output': ''}, DF], deployment={'git_type': 'bitbucket'},
     earlierDeployments=[{'deployment_uuid': 'dep0000000000000000000000', 'status': 'finished', 'commit': BB, 'pull_request_id': PR, 'git_type': 'bitbucket'}], **BB_HOSTED)
case('bitbucket.no-commit', 'a Bitbucket pull request without a commit and no earlier deployment: it fails', dict(D, source_id=None, source_type=None, git_repository='https://bitbucket.org/acme/app.git'), [DF], deployment={'git_type': 'bitbucket'}, **BB_HOSTED)

# DP-149: a Docker Compose application's preview (deploy_docker_compose_buildpack with pull_request_id): its domains from
# generate_preview_fqdn_compose() in the job's constructor, the Compose file of the base branch read on the server (or the
# pull request's own from the checkout, for a branch of the repository itself), its pull request parse, and its own
# project "<uuid>-pr-7" and network "<uuid>-7".
COMPOSE = """services:
  web:
    build: .
    environment:
      - SERVICE_URL_WEB_3000
      - GREETING=${GREETING:-hello}
      - DB_PASSWORD=${SERVICE_PASSWORD_DB}
    volumes:
      - uploads:/app/uploads
    depends_on:
      - cache
  cache:
    image: redis:7-alpine
    volumes:
      - cache-data:/data
volumes:
  uploads:
  cache-data:
"""
PR_COMPOSE = COMPOSE.replace("  cache:\n", "  worker:\n    image: busybox:1.37\n    command: sleep infinity\n  cache:\n")
RENAMES = COMPOSE + "networks:\n  shared:\n    name: shared-network\n"
C = {'docker_registry_image_name': None, 'docker_registry_image_tag': None, 'source_id': 0, 'source_type': 'App\\Models\\GithubApp',
     'git_repository': 'coollabsio/coolify-examples', 'git_branch': 'main', 'ports_exposes': '3000', 'build_pack': 'dockercompose', 'fqdn': None,
     'docker_compose_location': '/docker-compose.yaml', 'base_directory': '/', 'docker_compose_raw': COMPOSE,
     'docker_compose_domains': '{"web":{"domain":"https://web.example.com:3000"}}'}
READ = {'match': 'ls-tree HEAD', 'output': COMPOSE}
CLS = {'match': 'ls-remote', 'output': PR_SHA + '\trefs/pull/7/head\n'}
OLD_WEB = '{"ID":"oldweb7","Names":"web-' + APP + '-pr-7","State":"running","Labels":"coolify.managed=true,coolify.pullRequestId=7","Image":"' + APP + '_web:pr-7"}\n'
case('dockercompose.first', 'a Docker Compose application\'s first preview: the base branch\'s file, the preview\'s domains from the application\'s', C, [CLS, READ])
case('dockercompose.running', 'a Compose preview over its running containers: they go, the production ones stay', C, [CLS, READ, {'match': 'docker ps -a --filter', 'output': MAIN_LINE + OLD_WEB}])
case('dockercompose.vars', 'a Compose preview with preview variables and a generated secret of its own', C, [CLS, READ], variables=[V('GREETING', 'hi'), V('API_KEY', 'prod-key')], previewVariables=[V('GREETING', 'hello preview')])
case('dockercompose.public', 'a public Compose preview: the production values stay out, the secret is the preview\'s own', C, [CLS, READ], settings={'is_pr_deployments_public_enabled': True}, variables=[V('GREETING', 'hi'), V('API_KEY', 'prod-key')])
case('dockercompose.domain', 'a Compose preview keeps the domain it has', C, [CLS, READ], preview={'docker_compose_domains': '{"web":{"domain":"https://pr7-web.preview.example.org"}}', 'fqdn': 'https://pr7-web.preview.example.org'})
case('dockercompose.pr-file', 'the branch of the pull request is in the repository: the preview deploys the pull request\'s own Compose file', C, [CLS, READ, {'match': '__COOLIFY_COMPOSE_SYMLINK__', 'output': PR_COMPOSE}], preview={'is_same_repository': True})
case('dockercompose.pr-file.missing', 'the pull request\'s Compose file is missing: the deployment stops', C, [CLS, READ, {'match': '__COOLIFY_COMPOSE_SYMLINK__', 'output': '__COOLIFY_COMPOSE_NOT_FOUND__\n'}], preview={'is_same_repository': True})
case('dockercompose.renames', 'a Compose network with a fixed name: the preview renames its services and warns about hostnames', dict(C, docker_compose_raw=RENAMES), [CLS, {'match': 'ls-tree HEAD', 'output': RENAMES}], variables=[V('CACHE_URL', 'redis://cache:6379')])
case('dockercompose.build-fails', 'the build of a Compose preview fails', C, [CLS, READ, {'match': 'build --pull', 'errorOutput': 'failed to solve: exit code: 1\n', 'exitCode': 1}])

ids = [r['id'] for r in runs]
assert len(ids) == len(set(ids))
doc['runs'] += runs
json.dump(doc, open(path, 'w'), indent=2, ensure_ascii=False)
open(path, 'a').write('\n')
print(len(runs), 'preview runs,', len(doc['runs']), 'runs in all')
