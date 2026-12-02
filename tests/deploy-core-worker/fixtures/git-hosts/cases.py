#!/usr/bin/env python3
"""Writes cases.json: the GitLab, Gitea and Bitbucket webhook deliveries (signed here) and the Git import cases (DP-153).

    python3 cases.py > cases.json

The secrets, tokens and keys are throwaway test values: they protect nothing.
"""
import hashlib
import hmac
import json

SERVER_KEY = open(__file__.rsplit('/', 1)[0] + '/../ssh-keys/ed25519.openssh').read()
DEPLOY_KEY = """-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz
c2gtZWQyNTUxOQAAACBRA7i5Th4DYoMYywfRDk10fl6bFLmcOGrLMWcfqQlcmAAA
AIiu9QcRrvUHEQAAAAtzc2gtZWQyNTUxOQAAACBRA7i5Th4DYoMYywfRDk10fl6b
FLmcOGrLMWcfqQlcmAAAAECTSD2qxDZ3IU4JVXJlawhcd/Ksr92kiYe8qKs4xqk/
pFEDuLlOHgNigxjLB9EOTXR+XpsUuZw4assxZx+pCVyYAAAAAAECAwQF
-----END OPENSSH PRIVATE KEY-----"""

SHA = '4a3c2b1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b'
BEFORE = '1111111111111111111111111111111111111111'
SHORT = 'abcdef123456'
GITLAB_SECRET = 'gitlab-manual-secret-0123456789'
GITEA_SECRET = 'gitea-manual-secret-0123456789ab'
BITBUCKET_SECRET = 'bitbucket-manual-secret-0123456'
GITLAB_APP_TOKEN = 'gitlab-app-webhook-token-abcdef01'
GITEA_APP_SECRET = 'gitea-app-webhook-secret-abcdef01'

ONE = [{'name': 'server', 'functional': True}]


def body(payload):
    return json.dumps(payload, separators=(',', ':'))


def sign(secret, raw):
    return hmac.new(secret.encode(), raw.encode(), hashlib.sha256).hexdigest()


def app(**over):
    a = {'name': over.pop('name', 'app'), 'git_repository': 'https://gitlab.com/acme/app.git', 'git_branch': 'main', 'fqdn': 'https://app.example.com'}
    a.update(over)
    return a


def setup(applications, servers=None, **more):
    s = {'serverKey': SERVER_KEY, 'servers': servers or ONE, 'applications': applications}
    s.update(more)
    return s


webhooks = []


def webhook(id, path, headers, raw, s):
    webhooks.append({'id': id, 'path': path, 'headers': headers, 'body': raw, 'setup': s})


# ── GitLab ───────────────────────────────────────────────────────────────────────────────────────────

def gl_push(ref='refs/heads/main', after=SHA, messages=('Change',), files=('src/app.js',), name='acme/app', project_id=15, **extra):
    p = {'object_kind': 'push', 'ref': ref, 'before': BEFORE, 'after': after, 'project_id': project_id,
         'project': {'id': project_id, 'path_with_namespace': name},
         'commits': [{'id': SHA, 'message': m, 'added': [], 'modified': list(files), 'removed': []} for m in messages]}
    p.update(extra)
    return p


def gl_mr(action='open', iid=7, source=15, target=15, project=15, title='Add a thing', message='Change', name='acme/app', **attrs):
    a = {'iid': iid, 'action': action, 'title': title, 'url': f'https://gitlab.com/acme/app/-/merge_requests/{iid}',
         'source_branch': 'feature', 'target_branch': 'main', 'source_project_id': source, 'target_project_id': target,
         'last_commit': {'id': SHA, 'message': message}}
    a.update(attrs)
    return {'object_kind': 'merge_request', 'project': {'id': project, 'path_with_namespace': name}, 'object_attributes': a}


GL_MANUAL = '/webhooks/source/gitlab/events/manual'
GL_APP = '/webhooks/source/gitlab/events'
JSON_TYPE = {'Content-Type': 'application/json'}


def gl_manual(id, payload, applications, token=GITLAB_SECRET, servers=None, headers=None, **more):
    h = dict(JSON_TYPE, **({'X-Gitlab-Event': 'Push Hook'} if payload.get('object_kind') == 'push' else {'X-Gitlab-Event': 'Merge Request Hook'}))
    if token is not None:
        h['X-Gitlab-Token'] = token
    h.update(headers or {})
    webhook('gitlab.manual.' + id, GL_MANUAL, h, body(payload), setup(applications, servers, **more))


GL_APP_ROW = app(manual_webhook_secret_gitlab=GITLAB_SECRET)
gl_manual('push.deploy', gl_push(), [GL_APP_ROW])
gl_manual('push.wrong-token', gl_push(), [GL_APP_ROW], token='not-the-secret-000000000000')
gl_manual('push.no-token', gl_push(), [GL_APP_ROW], token=None)
gl_manual('push.no-secret', gl_push(), [app()])
gl_manual('push.no-application', gl_push(name='acme/other'), [GL_APP_ROW])
gl_manual('push.other-branch', gl_push(ref='refs/heads/develop'), [GL_APP_ROW])
gl_manual('push.branch-deleted', gl_push(after='0' * 40), [GL_APP_ROW])
gl_manual('push.no-branch', gl_push(ref=''), [GL_APP_ROW])
gl_manual('push.invalid-repository', gl_push(name='acme'), [GL_APP_ROW])
gl_manual('push.event-not-allowed', {'object_kind': 'tag_push', 'ref': 'refs/tags/v1'}, [GL_APP_ROW])
gl_manual('push.invalid-after', gl_push(after='not-a-sha'), [GL_APP_ROW])
gl_manual('push.skip', gl_push(messages=('Fix [skip ci]',)), [GL_APP_ROW])
gl_manual('push.disabled', gl_push(), [dict(GL_APP_ROW, settings={'is_auto_deploy_enabled': False})])
gl_manual('push.watch-paths', gl_push(), [dict(GL_APP_ROW, watch_paths='docs/**')])
gl_manual('push.watch-paths-match', gl_push(), [dict(GL_APP_ROW, watch_paths='src/**')])
gl_manual('push.server-not-functional', gl_push(), [GL_APP_ROW], servers=[{'name': 'down', 'functional': False}])
gl_manual('push.two-apps-one-secret', gl_push(), [GL_APP_ROW, app(name='other', manual_webhook_secret_gitlab='another-secret-0123456789abc')])
gl_manual('push.subpath', gl_push(), [dict(GL_APP_ROW, git_repository='https://git.example.com/gitlab/acme/app.git')])
gl_manual('push.ssh-url', gl_push(), [dict(GL_APP_ROW, git_repository='git@gitlab.com:acme/app.git')])
PR_APP = dict(GL_APP_ROW, settings={'is_preview_deployments_enabled': True})
gl_manual('mr.open', gl_mr(), [PR_APP])
gl_manual('mr.update', gl_mr(action='update'), [PR_APP])
gl_manual('mr.reopen', gl_mr(action='reopen'), [PR_APP])
gl_manual('mr.disabled', gl_mr(), [GL_APP_ROW])
gl_manual('mr.skip', gl_mr(title='WIP [skip cd]'), [PR_APP])
gl_manual('mr.fork', gl_mr(source=99), [PR_APP])
gl_manual('mr.fork-public', gl_mr(source=99), [dict(PR_APP, settings={'is_preview_deployments_enabled': True, 'is_pr_deployments_public_enabled': True})])
gl_manual('mr.other-target', gl_mr(target=16), [PR_APP])
gl_manual('mr.close', gl_mr(action='close'), [PR_APP], previews=[{'application': 0, 'pull_request_id': 7, 'pull_request_html_url': 'https://gitlab.com/acme/app/-/merge_requests/7', 'git_type': 'gitlab'}])
gl_manual('mr.merge', gl_mr(action='merge'), [dict(PR_APP, git_branch='release')], previews=[{'application': 0, 'pull_request_id': 7, 'pull_request_html_url': 'https://gitlab.com/acme/app/-/merge_requests/7', 'git_type': 'gitlab'}])
gl_manual('mr.close-none', gl_mr(action='close'), [PR_APP])
gl_manual('mr.approved', gl_mr(action='approved'), [PR_APP])
gl_manual('mr.invalid-iid', gl_mr(iid='seven'), [PR_APP])
gl_manual('mr.invalid-title', gl_mr(title=['x']), [PR_APP])
gl_manual('mr.no-target', gl_mr(target_branch=None), [PR_APP])
gl_manual('mr.compose', gl_mr(), [dict(PR_APP, build_pack='dockercompose', fqdn=None, docker_compose_domains='{"web":{"domain":"https://web.example.com"}}')])


def gl_app(id, payload, applications, token=GITLAB_APP_TOKEN, event=None, servers=None, **more):
    h = dict(JSON_TYPE, **{'X-Gitlab-Event': event or ('Push Hook' if payload.get('object_kind') == 'push' else 'Merge Request Hook')})
    if token is not None:
        h['X-Gitlab-Token'] = token
    webhook('gitlab.app.' + id, GL_APP, h, body(payload), setup(applications, servers, gitlabApp={'webhook_token': GITLAB_APP_TOKEN}, **more))


GL_SOURCE_APP = app(source='app', repository_project_id=15, git_repository='acme/app')
gl_app('push.deploy', gl_push(), [GL_SOURCE_APP])
gl_app('push.wrong-token', gl_push(), [GL_SOURCE_APP], token='wrong-token')
gl_app('push.no-token', gl_push(), [GL_SOURCE_APP], token=None)
gl_app('push.event-not-allowed', {'object_kind': 'note'}, [GL_SOURCE_APP])
gl_app('push.other-project', gl_push(project_id=16), [GL_SOURCE_APP])
gl_app('push.no-project', {'object_kind': 'push', 'ref': 'refs/heads/main', 'after': SHA}, [GL_SOURCE_APP])
gl_app('push.branch-deleted', gl_push(after='0' * 40), [GL_SOURCE_APP])
gl_app('push.no-branch', gl_push(ref=None), [GL_SOURCE_APP])
gl_app('push.skip', gl_push(messages=('a [skip ci]', 'b [skip cd]')), [GL_SOURCE_APP])
gl_app('push.disabled', gl_push(), [dict(GL_SOURCE_APP, settings={'is_auto_deploy_enabled': False})])
gl_app('push.watch-paths', gl_push(), [dict(GL_SOURCE_APP, watch_paths='docs/**')])
gl_app('push.server-not-functional', gl_push(), [GL_SOURCE_APP], servers=[{'name': 'down', 'functional': False}])
sys_push = gl_push()
del sys_push['object_kind']
del sys_push['project']['id']
sys_push['event_name'] = 'push'
gl_app('push.system-hook', sys_push, [GL_SOURCE_APP], event='System Hook')
GL_SOURCE_PR = dict(GL_SOURCE_APP, settings={'is_preview_deployments_enabled': True})
gl_app('mr.open', gl_mr(), [GL_SOURCE_PR])
gl_app('mr.disabled', gl_mr(), [GL_SOURCE_APP])
gl_app('mr.skip', gl_mr(message='Change [skip ci]'), [GL_SOURCE_PR])
gl_app('mr.fork', gl_mr(source=99), [GL_SOURCE_PR])
gl_app('mr.close', gl_mr(action='close'), [GL_SOURCE_PR], previews=[{'application': 0, 'pull_request_id': 7, 'pull_request_html_url': 'https://gitlab.com/acme/app/-/merge_requests/7', 'git_type': 'gitlab'}])
gl_app('mr.close-none', gl_mr(action='close'), [GL_SOURCE_PR])
gl_app('mr.no-branch', gl_mr(source_branch=''), [GL_SOURCE_PR])
gl_app('mr.invalid-url', gl_mr(url='javascript:alert(1)'), [GL_SOURCE_PR])

# ── Gitea ────────────────────────────────────────────────────────────────────────────────────────────


def gt_push(ref='refs/heads/main', after=SHA, messages=('Change',), name='acme/app', repo_id=42):
    return {'ref': ref, 'before': BEFORE, 'after': after, 'repository': {'id': repo_id, 'full_name': name},
            'commits': [{'id': SHA, 'message': m, 'added': ['src/app.js'], 'modified': [], 'removed': []} for m in messages]}


def gt_pr(action='opened', number=7, head_repo=42, base_repo=42, repo_id=42, title='Add a thing', name='acme/app'):
    return {'action': action, 'number': number,
            'pull_request': {'html_url': f'https://gitea.example.com/acme/app/pulls/{number}', 'title': title,
                             'head': {'ref': 'feature', 'sha': SHA, 'repo': {'id': head_repo}},
                             'base': {'ref': 'main', 'repo': {'id': base_repo}}},
            'repository': {'id': repo_id, 'full_name': name}}


GT_MANUAL = '/webhooks/source/gitea/events/manual'
GT_APP = '/webhooks/source/gitea/events'


def gt_manual(id, event, payload, applications, secret=GITEA_SECRET, servers=None, form=False, headers=None, **more):
    raw = body(payload) if not form else 'payload=' + __import__('urllib.parse').parse.quote(body(payload), safe='')
    h = {'Content-Type': 'application/x-www-form-urlencoded' if form else 'application/json', 'X-Gitea-Event': event}
    if secret is not None:
        h['X-Hub-Signature-256'] = 'sha256=' + sign(secret, raw)
    for name, value in (headers or {}).items():
        if value is None:
            h.pop(name, None)
        else:
            h[name] = value
    webhook('gitea.manual.' + id, GT_MANUAL, h, raw, setup(applications, servers, **more))


GT_ROW = app(git_repository='https://gitea.example.com/acme/app.git', manual_webhook_secret_gitea=GITEA_SECRET)
GT_PR = dict(GT_ROW, settings={'is_preview_deployments_enabled': True})
gt_manual('push.deploy', 'push', gt_push(), [GT_ROW])
gt_manual('push.form', 'push', gt_push(), [GT_ROW], form=True)
gt_manual('push.forgejo', 'push', gt_push(), [GT_ROW], headers={'X-Gitea-Event': None, 'X-Forgejo-Event': 'push'})
gt_manual('push.wrong-signature', 'push', gt_push(), [GT_ROW], secret='another-secret')
gt_manual('push.no-signature', 'push', gt_push(), [GT_ROW], secret=None)
gt_manual('push.no-application', 'push', gt_push(name='acme/other'), [GT_ROW])
gt_manual('push.ping', 'ping', {'zen': 'hi'}, [GT_ROW])
gt_manual('push.unsupported', 'issues', {'action': 'opened'}, [GT_ROW])
gt_manual('push.branch-deleted', 'push', gt_push(after='0' * 40), [GT_ROW])
gt_manual('push.no-branch', 'push', gt_push(ref=''), [GT_ROW])
gt_manual('push.invalid-repository', 'push', gt_push(name='-'), [GT_ROW])
gt_manual('push.skip', 'push', gt_push(messages=('[skip cd] only',)), [GT_ROW])
gt_manual('push.disabled', 'push', gt_push(), [dict(GT_ROW, settings={'is_auto_deploy_enabled': False})])
gt_manual('push.watch-paths', 'push', gt_push(), [dict(GT_ROW, watch_paths='docs/**')])
gt_manual('push.server-not-functional', 'push', gt_push(), [GT_ROW], servers=[{'name': 'down', 'functional': False}])
gt_manual('pr.opened', 'pull_request', gt_pr(), [GT_PR])
gt_manual('pr.synchronized', 'pull_request', gt_pr(action='synchronized'), [GT_PR])
gt_manual('pr.disabled', 'pull_request', gt_pr(), [GT_ROW])
gt_manual('pr.skip', 'pull_request', gt_pr(title='[skip ci] draft'), [GT_PR])
gt_manual('pr.fork', 'pull_request', gt_pr(head_repo=43), [GT_PR])
gt_manual('pr.closed', 'pull_request', gt_pr(action='closed'), [GT_PR], previews=[{'application': 0, 'pull_request_id': 7, 'pull_request_html_url': 'https://gitea.example.com/acme/app/pulls/7', 'git_type': 'gitea'}])
gt_manual('pr.closed-none', 'pull_request', gt_pr(action='closed'), [GT_PR])
gt_manual('pr.edited', 'pull_request', gt_pr(action='edited'), [GT_PR])
gt_manual('pr.invalid-number', 'pull_request', gt_pr(number=0), [GT_PR])


def gt_app(id, event, payload, applications, signature='gitea', servers=None, **more):
    raw = body(payload)
    h = {'Content-Type': 'application/json', 'X-Gitea-Event': event}
    if signature == 'gitea':
        h['X-Gitea-Signature'] = sign(GITEA_APP_SECRET, raw)
    elif signature == 'forgejo':
        h['X-Forgejo-Signature'] = sign(GITEA_APP_SECRET, raw)
    elif signature == 'hub':
        h['X-Hub-Signature-256'] = 'sha256=' + sign(GITEA_APP_SECRET, raw)
    elif signature == 'wrong':
        h['X-Gitea-Signature'] = sign('wrong', raw)
    webhook('gitea.app.' + id, GT_APP, h, raw, setup(applications, servers, giteaApp={'webhook_secret': GITEA_APP_SECRET}, **more))


GT_SOURCE = app(source='app', repository_project_id=42, git_repository='acme/app')
GT_SOURCE_PR = dict(GT_SOURCE, settings={'is_preview_deployments_enabled': True})
gt_app('push.deploy', 'push', gt_push(), [GT_SOURCE])
gt_app('push.forgejo-signature', 'push', gt_push(), [GT_SOURCE], signature='forgejo')
gt_app('push.hub-signature', 'push', gt_push(), [GT_SOURCE], signature='hub')
gt_app('push.wrong-signature', 'push', gt_push(), [GT_SOURCE], signature='wrong')
gt_app('push.no-signature', 'push', gt_push(), [GT_SOURCE], signature=None)
gt_app('push.ping', 'ping', {}, [GT_SOURCE])
gt_app('push.event-not-allowed', 'release', {}, [GT_SOURCE])
gt_app('push.other-repository', 'push', gt_push(repo_id=43), [GT_SOURCE])
gt_app('push.no-repository', 'push', {'ref': 'refs/heads/main'}, [GT_SOURCE])
gt_app('push.skip', 'push', gt_push(messages=('x [skip ci]',)), [GT_SOURCE])
gt_app('push.disabled', 'push', gt_push(), [dict(GT_SOURCE, settings={'is_auto_deploy_enabled': False})])
gt_app('pr.opened', 'pull_request', gt_pr(), [GT_SOURCE_PR])
gt_app('pr.reopened', 'pull_request', gt_pr(action='reopened'), [GT_SOURCE_PR])
gt_app('pr.skip', 'pull_request', gt_pr(title='[skip cd]'), [GT_SOURCE_PR])
gt_app('pr.fork-public', 'pull_request', gt_pr(head_repo=43), [dict(GT_SOURCE, settings={'is_preview_deployments_enabled': True, 'is_pr_deployments_public_enabled': True})])
gt_app('pr.closed', 'pull_request', gt_pr(action='closed'), [GT_SOURCE_PR], previews=[{'application': 0, 'pull_request_id': 7, 'pull_request_html_url': 'https://gitea.example.com/acme/app/pulls/7', 'git_type': 'gitea'}])
gt_app('pr.server-not-functional', 'pull_request', gt_pr(), [GT_SOURCE_PR], servers=[{'name': 'down', 'functional': False}])

# ── Bitbucket ────────────────────────────────────────────────────────────────────────────────────────

REPO_UUID = '{3a6b1c2d-0000-4000-8000-000000000001}'
FORK_UUID = '{3a6b1c2d-0000-4000-8000-000000000002}'


def bb_push(changes=None, name='acme/app'):
    if changes is None:
        changes = [('main', SHORT, ['Change'])]
    return {'repository': {'full_name': name, 'uuid': REPO_UUID},
            'push': {'changes': [({'new': None, 'old': {'name': b}} if h is None else {'new': {'name': b, 'target': {'hash': h}}, 'commits': [{'message': m} for m in ms]}) for b, h, ms in changes]}}


def bb_pr(id=7, title='Add a thing', source_repo=REPO_UUID, dest_repo=REPO_UUID, commit=SHORT, dest='main'):
    return {'repository': {'full_name': 'acme/app', 'uuid': REPO_UUID},
            'pullrequest': {'id': id, 'title': title, 'links': {'html': {'href': f'https://bitbucket.org/acme/app/pull-requests/{id}'}},
                            'source': {'branch': {'name': 'feature'}, 'commit': {'hash': commit}, 'repository': {'uuid': source_repo}},
                            'destination': {'branch': {'name': dest}, 'repository': {'uuid': dest_repo}}}}


BB_MANUAL = '/webhooks/source/bitbucket/events/manual'


def bb(id, event, payload, applications, secret=BITBUCKET_SECRET, prefix='sha256=', servers=None, **more):
    raw = body(payload)
    h = {'Content-Type': 'application/json', 'X-Event-Key': event}
    if secret is not None:
        h['X-Hub-Signature'] = prefix + sign(secret, raw)
    webhook('bitbucket.manual.' + id, BB_MANUAL, h, raw, setup(applications, servers, **more))


BB_ROW = app(git_repository='https://bitbucket.org/acme/app.git', manual_webhook_secret_bitbucket=BITBUCKET_SECRET)
BB_PR = dict(BB_ROW, settings={'is_preview_deployments_enabled': True})
bb('push.deploy', 'repo:push', bb_push(), [BB_ROW])
bb('push.ssh-url', 'repo:push', bb_push(), [dict(BB_ROW, git_repository='git@bitbucket.org:acme/app.git')])
bb('push.two-branches', 'repo:push', bb_push([('develop', '0123456789ab', ['x']), ('main', SHORT, ['y']), ('main', 'ffffffffffff', ['z'])]), [BB_ROW, dict(BB_ROW, name='dev', git_branch='develop')])
bb('push.deleted-branch', 'repo:push', bb_push([('main', None, [])]), [BB_ROW])
bb('push.wrong-signature', 'repo:push', bb_push(), [BB_ROW], secret='another-secret')
bb('push.sha1', 'repo:push', bb_push(), [BB_ROW], prefix='sha1=')
bb('push.no-signature', 'repo:push', bb_push(), [BB_ROW], secret=None)
bb('push.no-application', 'repo:push', bb_push(name='acme/other'), [BB_ROW])
bb('push.not-handled', 'repo:fork', {}, [BB_ROW])
bb('push.invalid-hash', 'repo:push', bb_push([('main', 'xyz', ['m'])]), [BB_ROW])
bb('push.invalid-repository', 'repo:push', bb_push(name='acme'), [BB_ROW])
bb('push.skip', 'repo:push', bb_push([('main', SHORT, ['[skip ci] a', '[skip cd] b'])]), [BB_ROW])
bb('push.disabled', 'repo:push', bb_push(), [dict(BB_ROW, settings={'is_auto_deploy_enabled': False})])
bb('push.server-not-functional', 'repo:push', bb_push(), [BB_ROW], servers=[{'name': 'down', 'functional': False}])
bb('pr.created', 'pullrequest:created', bb_pr(), [BB_PR])
bb('pr.updated', 'pullrequest:updated', bb_pr(), [BB_PR])
bb('pr.disabled', 'pullrequest:created', bb_pr(), [BB_ROW])
bb('pr.skip', 'pullrequest:created', bb_pr(title='[skip ci]'), [BB_PR])
bb('pr.fork', 'pullrequest:created', bb_pr(source_repo=FORK_UUID), [BB_PR])
bb('pr.fork-public', 'pullrequest:created', bb_pr(source_repo=FORK_UUID), [dict(BB_ROW, settings={'is_preview_deployments_enabled': True, 'is_pr_deployments_public_enabled': True})])
bb('pr.fulfilled', 'pullrequest:fulfilled', bb_pr(), [BB_PR], previews=[{'application': 0, 'pull_request_id': 7, 'pull_request_html_url': 'https://bitbucket.org/acme/app/pull-requests/7', 'git_type': 'bitbucket'}])
bb('pr.rejected-other-branch', 'pullrequest:rejected', bb_pr(), [dict(BB_PR, git_branch='release')], previews=[{'application': 0, 'pull_request_id': 7, 'pull_request_html_url': 'https://bitbucket.org/acme/app/pull-requests/7', 'git_type': 'bitbucket'}])
bb('pr.rejected-none', 'pullrequest:rejected', bb_pr(), [BB_PR])
bb('pr.invalid-id', 'pullrequest:created', bb_pr(id=-1), [BB_PR])
bb('pr.no-branch', 'pullrequest:created', bb_pr(dest=''), [BB_PR])

# ── Git import commands ──────────────────────────────────────────────────────────────────────────────

git_imports = []


def gi(id, repository, args, key=False, settings=None, branch='main'):
    a = {'name': 'app', 'git_repository': repository, 'git_branch': branch}
    if key:
        a['deployKey'] = DEPLOY_KEY
    # Coolify's defaults turn shallow clones, submodules and LFS on; a case without settings turns them off.
    a['settings'] = dict({'is_git_shallow_clone_enabled': False, 'is_git_submodules_enabled': False, 'is_git_lfs_enabled': False}, **(settings or {}))
    git_imports.append({'id': id, 'serverKey': SERVER_KEY, 'application': a, 'args': dict({'deploymentUuid': 'dep0000000000000000000001'}, **args)})


REPOS = {
    'gitlab-https': ('https://gitlab.com/acme/app.git', False),
    'gitlab-key': ('git@gitlab.com:acme/app.git', True),
    'gitlab-ssh-port': ('ssh://git@gitlab.example.com:2222/acme/app.git', True),
    'gitea-https': ('https://gitea.example.com/acme/app.git', False),
    'gitea-key': ('git@gitea.example.com:acme/app.git', True),
    'bitbucket-https': ('https://bitbucket.org/acme/app.git', False),
    'bitbucket-key': ('git@bitbucket.org:acme/app.git', True),
    'selfhosted-subpath': ('https://git.example.com/gitlab/acme/app.git', False),
}
TYPES = {'gitlab-https': 'gitlab', 'gitlab-key': 'gitlab', 'gitlab-ssh-port': 'gitlab', 'gitea-https': 'gitea', 'gitea-key': 'gitea',
         'bitbucket-https': 'bitbucket', 'bitbucket-key': 'bitbucket', 'selfhosted-subpath': 'gitlab'}
SHALLOW_ALL = {'is_git_shallow_clone_enabled': True, 'is_git_submodules_enabled': True, 'is_git_lfs_enabled': True}
for name, (repository, key) in REPOS.items():
    gi(f'{name}.head', repository, {}, key)
    gi(f'{name}.commit', repository, {'commit': SHA}, key)
    gi(f'{name}.commit-shallow', repository, {'commit': SHA}, key, SHALLOW_ALL)
    pr_commit = SHORT if TYPES[name] == 'bitbucket' else 'HEAD'
    gi(f'{name}.pr', repository, {'pullRequestId': 7, 'gitType': TYPES[name], 'commit': pr_commit}, key)
    gi(f'{name}.pr-submodules', repository, {'pullRequestId': 7, 'gitType': TYPES[name], 'commit': SHA}, key, {'is_git_submodules_enabled': True})
    gi(f'{name}.pr-shallow', repository, {'pullRequestId': 7, 'gitType': TYPES[name], 'commit': pr_commit}, key, SHALLOW_ALL)
    gi(f'{name}.pr-no-type', repository, {'pullRequestId': 7, 'commit': SHA}, key)
gi('gitlab-key.pr-github-type', 'git@gitlab.com:acme/app.git', {'pullRequestId': 7, 'gitType': 'github', 'commit': SHA}, True)
gi('gitlab-key.branch-quote', "git@gitlab.com:acme/app.git", {'pullRequestId': 3, 'gitType': 'bitbucket', 'commit': SHA}, True, branch="release/1.0")
gi('bitbucket-https.branch-name', 'https://bitbucket.org/acme/app.git', {'pullRequestId': 12, 'gitType': 'bitbucket', 'commit': SHA}, branch='feature/x')

print(json.dumps({'gitImports': git_imports, 'webhooks': webhooks}, indent=2, ensure_ascii=False))
