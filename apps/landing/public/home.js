// Home page: the demo of the panel (sample data, no network calls), the cost switch and the service search.
// The service list mirrors services/index.html; test/pages.test.mjs checks that they match.
{
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ic = n => `<svg class="i" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const calm = matchMedia('(prefers-reduced-motion: reduce)');

/* ---------- Sample data. Made up; addresses are from the documentation ranges. ---------- */
const app = (id, repo, domain, server, pack = 'Railpack', branch = 'main', port = 3000) =>
  ({ id, kind: 'app', type: 'Application', repo, domain, server, pack, branch, port, status: 'Running', deploys: [], env: [['NODE_ENV', 'production'], ['DATABASE_URL', 'postgres://app:sample@orders-db:5432/app'], ['PUBLIC_URL', 'https://' + domain]] });
const db = (id, type, image, server) => ({ id, kind: 'db', type, image, server, status: 'Running', backups: type !== 'Redis' });
const svc = (id, type, domain, server) => ({ id, kind: 'service', type, domain, server, status: 'Running' });
const teams = [
  { name: 'Acme', projects: [
      { id: 'shop', env: { production: [app('storefront', 'acme/storefront', 'shop.example.com', 'falkenstein-1'), app('orders-api', 'acme/orders-api', 'api.example.com', 'falkenstein-1', 'Dockerfile', 'main', 8080), db('orders-db', 'PostgreSQL', 'postgres:17-alpine', 'falkenstein-1'), db('cache', 'Redis', 'redis:7.2', 'falkenstein-1')], staging: [app('storefront-next', 'acme/storefront', 'next.example.com', 'helsinki-1', 'Railpack', 'develop')] } },
      { id: 'internal', env: { production: [svc('analytics', 'Umami', 'stats.example.com', 'helsinki-1'), svc('uptime', 'Uptime Kuma', 'status.example.com', 'helsinki-1'), svc('automations', 'n8n', 'flows.example.com', 'helsinki-1')] } }],
    servers: [{ id: 'falkenstein-1', ip: '203.0.113.10', role: 'Deployments and builds', cpu: 34, mem: 58 }, { id: 'helsinki-1', ip: '203.0.113.24', role: 'Deployments and builds', cpu: 12, mem: 41 }, { id: 'builder', ip: '203.0.113.31', role: 'Builds only', cpu: 3, mem: 17 }] },
  { name: 'Client work', projects: [
      { id: 'bakery-site', env: { production: [app('bakery', 'studio/bakery', 'bakery.example.org', 'mumbai-1', 'Static', 'main', 80)] } },
      { id: 'clinic-portal', env: { production: [app('portal', 'studio/clinic-portal', 'portal.example.org', 'mumbai-1'), db('portal-db', 'MySQL', 'mysql:8', 'mumbai-1')] } }],
    servers: [{ id: 'mumbai-1', ip: '198.51.100.7', role: 'Deployments and builds', cpu: 21, mem: 46 }] }];
const channels = [['Email', 1], ['Discord', 0], ['Telegram', 0], ['Slack', 1], ['Pushover', 0], ['Webhook', 0]];
const past = (sha, msg, took, ago) => ({ sha, msg, took, ago, status: 'Success', lines: null });
teams[0].projects[0].env.production[0].deploys = [past('8f3c1d2', 'Show delivery date in cart', '48s', '2 hours ago'), past('b41a9e7', 'Update dependencies', '1m 12s', 'Yesterday')];
teams[0].projects[0].env.production[1].deploys = [past('20cd94f', 'Validate postcode', '1m 04s', '3 days ago')];
teams[0].projects[0].env.staging[0].deploys = [past('e7710ba', 'Try new product page', '51s', '5 hours ago')];
teams[1].projects[0].env.production[0].deploys = [past('5d0e3aa', 'New opening hours', '19s', '4 days ago')];
teams[1].projects[1].env.production[0].deploys = [past('c93b110', 'Fix booking form', '55s', '1 week ago')];

/* ---------- State ---------- */
const S = { team: 0, v: { n: 'resource', p: 'shop', e: 'production', r: 'storefront', tab: 'General' }, q: '', float: 'open', mode: 'git', run: null, engine: 'PostgreSQL', term: null, shown: {}, valid: null, url: 'https://github.com/acme/docs', img: 'ghcr.io/acme/worker:1.4', err: '' };
const T = () => teams[S.team];
const proj = id => T().projects.find(p => p.id === id);
const all = () => T().projects.flatMap(p => Object.entries(p.env).flatMap(([e, rs]) => rs.map(r => ({ p, e, r }))));
const find = (p, e, r) => proj(p)?.env[e]?.find(x => x.id === r);
const cur = () => find(S.v.p, S.v.e, S.v.r);
const kindIcon = r => ({ app: 'code-xml', db: 'database', service: 'box' })[r.kind];
const dot = s => `<i class="dot ${/Running|Success|Ready|Healthy/.test(s) ? 'ok' : /progress|Starting|Restarting|Validating|Queued/.test(s) ? 'run' : /Exited|Failed|Cancelled/.test(s) ? 'bad' : ''}"></i>`;
const st = s => `<span class="st">${dot(s)}${esc(s)}</span>`;
const go = v => `data-go='${esc(JSON.stringify(v))}'`;
const resGo = o => go({ n: 'resource', p: o.p.id, e: o.e, r: o.r.id, tab: 'General' });

/* ---------- Views ---------- */
const NAV = [['', [['dashboard', 'Dashboard', 'house'], ['projects', 'Projects', 'folder'], ['monitoring', 'Monitoring', 'activity'], ['terminal', 'Terminal', 'terminal']]],
  ['Infrastructure', [['servers', 'Servers', 'server'], ['integrations', 'Integrations', 'plug'], ['variables', 'Shared Variables', 'variable']]],
  ['Manage', [['team', 'Team', 'users'], ['notifications', 'Notifications', 'bell'], ['keys', 'Keys & Tokens', 'key-round'], ['tags', 'Tags', 'tags']]]];
const PARENT = { project: 'projects', resource: 'projects', server: 'servers' };

function side() {
  const on = PARENT[S.v.n] || S.v.n, n = T().servers.length;
  return `<button class="team" data-act="team" data-k="team" aria-label="Team ${esc(T().name)}. Switch team"><span class="ava">${esc(T().name[0])}</span>${esc(T().name)}${ic('chevrons-up-down')}</button>
  <label class="find">${ic('search')}<input id="find" type="search" placeholder="Search" aria-label="Search resources" autocomplete="off" value="${esc(S.q)}"></label>
  <div class="nav" role="navigation" aria-label="Demo panel">${NAV.map(([h, items]) => (h ? `<small>${h}</small>` : '') + items.map(([id, label, icon]) => `<button ${go({ n: id })} data-k="nav-${id}" ${on === id ? 'aria-current="page"' : ''}>${ic(icon)}${esc(label)}</button>`).join('')).join('')}</div>
  <div class="quota"><i><b style="width:${n * 5}%"></b></i>${n} of 20 servers in this team</div>`;
}
function crumbs() {
  const v = S.v, sep = ic('chevron-right');
  const top = NAV.flatMap(g => g[1]).find(i => i[0] === (PARENT[v.n] || v.n));
  const out = [`<button ${go({ n: top ? top[0] : 'dashboard' })} data-k="c0">${esc(top ? top[1] : 'Search')}</button>`];
  if (v.p) out.push(`<button ${go({ n: 'project', p: v.p, e: v.e })} data-k="c1">${esc(v.p)}</button>`, `<span>${esc(v.e)}</span>`);
  if (v.r) out.push(`<span class="cut1">${esc(v.r)}</span>`);
  if (v.s) out.push(`<span>${esc(v.s)}</span>`);
  return out.join(sep) + '<span class="tag">Demo<span> with sample data</span></span>';
}
const TABS = { app: ['General', 'Environment Variables', 'Deployment Logs', 'Runtime Logs'], db: ['General', 'Backups', 'Runtime Logs'], service: ['General', 'Runtime Logs'] };
function tools() {
  const v = S.v;
  if (v.n === 'resource') {
    const r = cur(), busy = /progress|Starting|Restarting/.test(r.status);
    return TABS[r.kind].map(t => `<button class="pill" aria-pressed="${v.tab === t}" ${go({ ...v, tab: t, d: undefined })} data-k="t-${t}">${t}</button>`).join('') +
      (r.status === 'Exited' ? `<button class="pill hot gap" data-act="start" data-k="main">${ic('play')}${r.kind === 'app' ? 'Deploy' : 'Start'}</button>`
        : `<button class="pill gap" data-act="stop" data-k="stop" ${busy ? 'disabled' : ''}>${ic('circle-stop')}Stop</button><button class="pill hot" data-act="${r.kind === 'app' ? 'redeploy' : 'restart'}" data-k="main" ${busy ? 'disabled' : ''}>${ic('refresh-cw')}${r.kind === 'app' ? 'Redeploy' : 'Restart'}</button>`);
  }
  if (v.n === 'project') return Object.keys(proj(v.p).env).map(e => `<button class="pill" aria-pressed="${v.e === e}" ${go({ ...v, e })} data-k="t-${e}">${esc(e)}</button>`).join('') + `<button class="pill hot gap" data-act="new" data-k="main">${ic('plus')}New resource</button>`;
  if (v.n === 'server') return ['General', 'Proxy', 'Resources'].map(t => `<button class="pill" aria-pressed="${v.tab === t}" ${go({ ...v, tab: t })} data-k="t-${t}">${t}</button>`).join('') + `<button class="pill hot gap" data-act="validate" data-k="main" ${S.valid ? 'disabled' : ''}>${ic('refresh-cw')}${S.valid ? 'Validating…' : 'Validate connection'}</button>`;
  return '';
}
const doc = (icon, title, sub, rest) => `<div class="doc"><div class="tile">${ic(icon)}</div><h3 id="vt" tabindex="-1">${esc(title)}</h3><p>${sub}</p>${rest}</div>`;
const list = (c, head, rows, none = 'Nothing here yet.') => rows.length ? `<div class="list"${c ? ` style="--c:${c}"` : ''}>${head ? `<div class="head">${head.map((h, i) => `<span class="${i > 1 ? 'h' : ''}">${h}</span>`).join('')}</div>` : ''}${rows.join('')}</div>` : `<p class="empty">${none}</p>`;
const resRow = o => `<button ${resGo(o)} data-k="r-${o.p.id}-${o.e}-${esc(o.r.id)}"><b>${ic(kindIcon(o.r))}<span>${esc(o.r.id)}</span></b>${st(o.r.status)}<span class="h cut1">${esc(o.r.type)}</span><span class="h cut1">${esc(o.r.domain || o.r.server)}</span></button>`;
const RC = 'minmax(0,1.3fr) minmax(0,.8fr) minmax(0,.8fr) minmax(0,1.2fr)', RH = ['Resource', 'Status', 'Type', 'Domain or server'];
const srvRow = s => `<button ${go({ n: 'server', s: s.id, tab: 'General' })} data-k="s-${s.id}"><b>${ic('server')}<span>${esc(s.id)}</span></b>${st(S.valid === s.id ? 'Validating' : 'Ready')}<code class="h">${s.ip}</code><span class="h cut1">${esc(s.role)}</span></button>`;
const projRow = p => { const n = Object.values(p.env).flat().length, e = Object.keys(p.env).length; return `<button ${go({ n: 'project', p: p.id, e: 'production' })} data-k="p-${p.id}"><b>${ic('folder')}<span>${esc(p.id)}</span></b><span>${n} ${n === 1 ? 'resource' : 'resources'}</span><span class="h">${e} ${e === 1 ? 'environment' : 'environments'}</span></button>`; };
const depRow = (o, d, i) => `<button ${go({ n: 'resource', p: o.p.id, e: o.e, r: o.r.id, tab: 'Deployment Logs', d: i })} data-k="d-${o.r.id}-${i}"><b><span>${esc(o.label || d.msg)}</span></b><span data-st="${d.id || ''}">${st(d.status)}</span><code class="h">${d.sha}</code><span class="h">${d.ago}${d.took ? ', ' + d.took : ''}</span></button>`;
const flat = (icon, title, sub, rest) => `<div class="doc"><h3 id="vt" tabindex="-1">${esc(title)}</h3><p>${sub}</p><div style="height:22px"></div>${rest}</div>`;

const V = {
  dashboard() {
    const ds = all().flatMap(o => o.r.deploys ? o.r.deploys.map((d, i) => ({ o, d, i })) : []).slice(0, 3);
    return flat('', 'Dashboard', `${esc(T().name)}'s projects and servers.`, `<h5>Projects</h5>${list('', null, T().projects.map(projRow))}<h5>Servers</h5>${list(RC, null, T().servers.map(srvRow))}<h5>Recent deployments</h5>${list(RC, null, ds.map(x => depRow({ ...x.o, label: x.o.r.id }, x.d, x.i)))}`);
  },
  projects: () => flat('', 'Projects', 'Applications, databases and services, grouped by project.', list('', null, T().projects.map(projRow))),
  project() { const p = proj(S.v.p), e = S.v.e; return flat('', p.id, 'Resources in ' + esc(e) + '.', list(RC, RH, p.env[e].map(r => resRow({ p, e, r })))); },
  search() { const q = S.q.trim().toLowerCase(), hit = all().filter(o => [o.r.id, o.r.type, o.p.id, o.r.server, o.r.domain].join(' ').toLowerCase().includes(q)); return flat('', 'Search', `${hit.length} ${hit.length === 1 ? 'resource matches' : 'resources match'} “${esc(S.q)}”.`, list(RC, RH, hit.map(resRow), 'Try a name, a type such as Redis, or a server.')); },
  resource() {
    const r = cur(), o = { p: proj(S.v.p), e: S.v.e, r }, tab = S.v.tab;
    if (tab === 'General') {
      const sub = r.kind === 'app' ? (r.repo ? `${esc(r.repo)}, ${esc(r.branch)} branch` : esc(r.image)) : r.kind === 'db' ? `${esc(r.type)}, <code>${esc(r.image)}</code>` : `${esc(r.type)}, one-click service`;
      const facts = `<div class="facts"><span data-rs="${esc(r.id)}">${dot(r.status)}${esc(r.status)}</span><span>${ic('server')}${esc(r.server)}</span>${r.domain ? `<span>${ic('globe')}${esc(r.domain)}</span>` : ''}</div>`;
      const row = (k, v) => `<div><span>${k}</span><b><span>${v}</span></b></div>`, C = 'minmax(0,1fr) minmax(0,1.4fr)';
      const rest = r.kind === 'app' ? `<h5>Build &amp; deploy</h5>${list(C, null, [row('Build pack', esc(r.pack)), row('Base directory', '/'), row('Port', r.port)])}${r.deploys.length ? `<h5>Latest deployment</h5>${list(RC, null, [depRow(o, r.deploys[0], 0)])}` : ''}`
        : r.kind === 'db' ? `<h5>Connection</h5>${list(C, null, [row('Internal address', esc(r.id) + ':' + ({ PostgreSQL: 5432, MySQL: 3306, MariaDB: 3306, MongoDB: 27017, Redis: 6379, KeyDB: 6379, Dragonfly: 6379, ClickHouse: 9000 })[r.type]), row('Public access', 'Off'), row('Scheduled backups', r.backups ? 'Every day at 02:00' : 'None')])}`
        : `<h5>Containers</h5>${list(C, null, [row(esc(r.id), 'Running'), row('Storage', 'Persistent volume')])}`;
      return doc(kindIcon(r), r.id, sub, facts + rest);
    }
    if (tab === 'Environment Variables') return flat('', 'Environment Variables', 'Available to the build and the running container.', list('minmax(0,1fr) minmax(0,1.5fr) 32px', null, r.env.map(([k, v], i) => `<div style="--c:minmax(0,1fr) minmax(0,1.3fr) 32px!important"><b><span>${esc(k)}</span></b><code>${S.shown[r.id + i] ? esc(v) : '••••••••••••'}</code><button data-act="eye" data-i="${r.id + i}" data-k="eye${i}" aria-label="${S.shown[r.id + i] ? 'Hide' : 'Show'} ${esc(k)}">${ic(S.shown[r.id + i] ? 'eye-off' : 'eye')}</button></div>`)));
    if (tab === 'Backups') return flat('', 'Backups', 'Scheduled backups of this database.', r.backups ? list('', null, ['Today, 02:00', 'Yesterday, 02:00', '2 days ago, 02:00'].map(t => `<div><b><span>${t}</span></b>${st('Success')}<span class="h">S3, sample-backups</span></div>`)) + `<button class="pill" data-act="backup" data-k="bk">${ic('hard-drive')}Backup now</button>` : '<p class="empty">No backups scheduled for this database.</p>');
    if (tab === 'Runtime Logs') return flat('', 'Runtime Logs', 'What the container prints.', r.status === 'Exited' ? '<p class="empty">Logs will appear here when the container produces output.</p>' : `<div class="lines" role="log">${({ app: ['Server listening on port ' + r.port, 'GET / 200 in 14ms', 'GET /assets/app.css 200 in 2ms', 'GET /health 200 in 1ms'], db: ['starting up', 'listening on all addresses', 'ready to accept connections'], service: ['Starting ' + r.type, 'Database is up to date', 'Listening for requests'] })[r.kind].map((l, i) => `<p><time>09:41:${10 + i * 7}</time><span>${esc(l)}</span></p>`).join('')}</div>`);
    const d = r.deploys[S.v.d];
    if (!d) return flat('', 'Deployment Logs', r.deploys.length ? 'Choose a deployment to read its log.' : 'No deployments yet.', list(RC, ['Commit', 'Status', 'SHA', 'Started'], r.deploys.map((x, i) => depRow(o, x, i))));
    const ls = d.lines || script(r, d).map((l, i) => ({ t: stamp(i * 4), m: l[0], ok: l[2] }));
    return `<div class="doc" style="max-width:820px;margin-left:0"><h3 id="vt" tabindex="-1">Deployment</h3><p>${esc(d.msg)}, <code>${d.sha}</code></p><div style="height:20px"></div>
      <div class="logbar"><span data-st="${d.id || ''}">${st(d.status)}</span><label class="find">${ic('search')}<input id="logq" type="search" placeholder="Find in logs" aria-label="Find in logs" autocomplete="off"></label>${d.status === 'In progress' ? '<button class="pill" data-act="cancel" data-k="cancel">Cancel deployment</button>' : ''}</div>
      <div class="lines" role="log" tabindex="0" aria-label="Deployment log" data-log="${d.id || ''}">${ls.map(line).join('')}</div></div>`;
  },
  servers: () => flat('', 'Servers', 'Machines you own, connected over SSH.', list(RC, ['Server', 'Status', 'IP address', 'Role'], T().servers.map(srvRow))),
  server() {
    const s = T().servers.find(x => x.id === S.v.s), rs = all().filter(o => o.r.server === s.id), C = 'minmax(0,1fr) minmax(0,1.4fr)', row = (k, v) => `<div><span>${k}</span><b><span>${v}</span></b></div>`;
    if (S.v.tab === 'Resources') return flat('', 'Resources', 'Running on ' + esc(s.id) + '.', list(RC, RH, rs.map(resRow), 'This server only builds images.'));
    if (S.v.tab === 'Proxy') return flat('', 'Proxy', 'Serves your domains and their certificates on this server.', s.role === 'Builds only' ? '<p class="empty">A build server has no proxy.</p>' : list(C, null, [row('Proxy', 'Traefik'), row('Status', 'Running'), row('Domains', rs.filter(o => o.r.domain).length)]));
    return doc('server', s.id, 'The server is reachable, validated, and ready to host resources.', `<div class="facts"><span>${dot(S.valid ? 'Validating' : 'Ready')}${S.valid ? 'Validating' : 'Ready'}</span><span>${ic('box')}${rs.length} ${rs.length === 1 ? 'resource' : 'resources'}</span></div><h5>Connection</h5>${list(C, null, [row('IP address or domain', s.ip), row('SSH user', 'root'), row('SSH port', 22), row('Server role', esc(s.role))])}`);
  },
  monitoring: () => flat('', 'Metrics', 'CPU and memory on each server.', list('minmax(0,1fr) minmax(0,1fr) minmax(0,1fr)', ['Server', 'CPU', 'Memory'], T().servers.map(s => `<div><b><span>${esc(s.id)}</span></b><span>${s.cpu}%<span class="meter" style="display:block;margin-top:4px"><i style="width:${s.cpu}%"></i></span></span><span class="h">${s.mem}%<span class="meter" style="display:block;margin-top:4px"><i style="width:${s.mem}%"></i></span></span></div>`))),
  terminal() {
    const t = S.term && T().servers.find(s => s.id === S.term), rs = t ? all().filter(o => o.r.server === t.id) : [];
    return flat('', 'Terminal', 'Start a terminal session on a server.', `${list('', null, T().servers.map(s => `<button data-act="term" data-i="${s.id}" data-k="term-${s.id}"><b>${ic('terminal')}<span>${esc(s.id)}</span></b><span>${S.term === s.id ? 'Connected' : 'Connect'}</span><code class="h">${s.ip}</code></button>`))}${t ? `<div class="term" tabindex="0" role="log">root@${t.id}:~# docker ps --format "{{.Names}}  {{.Status}}"\n${rs.map(o => esc(o.r.id.padEnd(18)) + (o.r.status === 'Running' ? 'Up 3 days (healthy)' : esc(o.r.status))).join('\n') || '(no containers)'}\nroot@${t.id}:~# ▍</div>` : ''}`);
  },
  integrations: () => flat('', 'Integrations', 'Where code, images and backups come from and go to.', list('', null, [['Sources', 'GitHub App', 'Connected'], ['Destinations', 'Docker network', T().servers.length + ' servers'], ['Registries', 'ghcr.io', '1 login'], ['Storage', 'S3', 'sample-backups']].map(r => `<div><b><span>${r[0]}</span></b><span>${r[1]}</span><span class="h">${r[2]}</span></div>`))),
  variables: () => flat('', 'Shared Variables', 'Set once, used by many resources.', list('', null, [['Team', 'SENTRY_DSN'], ['Projects', 'COMPANY_NAME'], ['Environments', 'LOG_LEVEL'], ['Servers', 'REGION']].map(r => `<div><b><span>${r[0]}</span></b><code>${r[1]}</code><span class="h">1 variable</span></div>`))),
  team: () => flat('', T().name, 'Its servers, keys and resources belong to this team alone.', `<h5>Members</h5>${list('', null, [['You', 'Owner'], ['Maya', 'Admin'], ['Jonas', 'Member']].slice(0, S.team ? 2 : 3).map(m => `<div><b><span class="ava">${m[0][0]}</span><span>${m[0]}</span></b><span>${m[1]}</span><span class="h"></span></div>`))}<h5>Your teams</h5>${list('', null, teams.map((t, i) => `<button data-act="team" data-i="${i}" data-k="tm${i}"><b><span class="ava">${t.name[0]}</span><span>${esc(t.name)}</span></b><span>${i === S.team ? 'Current' : 'Switch'}</span><span class="h">${t.servers.length} of 20 servers</span></button>`))}`),
  notifications: () => flat('', 'Notifications', 'Where deployment, backup and server events are sent.', list('minmax(0,1fr) 40px', null, channels.map(([n, on], i) => `<div style="grid-template-columns:minmax(0,1fr) 40px"><b><span>${n}</span></b><button class="sw" role="switch" aria-checked="${!!on}" aria-label="${n}" data-act="chan" data-i="${i}" data-k="ch${i}"><i></i></button></div>`))),
  keys: () => flat('', 'Keys & Tokens', 'How Freeploy reaches your servers, and how scripts reach Freeploy.', `<h5>Private keys</h5>${list('', null, [`<div><b>${ic('key-round')}<span>laptop-ed25519</span></b><span>Used by ${T().servers.length} ${T().servers.length === 1 ? 'server' : 'servers'}</span><span class="h"></span></div>`])}<h5>API tokens</h5>${list('', null, [`<div><b>${ic('key-round')}<span>ci-deploys</span></b><span>deploy</span><span class="h">Used 2 hours ago</span></div>`])}`),
  tags: () => flat('', 'Tags', 'Group resources, and deploy a group with one call.', list('', null, [['web', all().filter(o => o.r.domain)], ['data', all().filter(o => o.r.kind === 'db')]].map(([t, rs]) => `<div><b>${ic('tags')}<span>${t}</span></b><span>${rs.length} ${rs.length === 1 ? 'resource' : 'resources'}</span><span class="h cut1">${esc(rs.slice(0, 2).map(o => o.r.id).join(', '))}</span></div>`))),
};

/* ---------- Deploys. The messages are the ones Freeploy's deployment engine writes. ---------- */
const stamp = (s = 0) => { const d = new Date(Date.now() + s * 1000); return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':'); };
const line = l => `<p class="${l.ok ? 'good' : ''}"><time>${l.t}</time><span>${esc(l.m)}</span></p>`;
function script(r, d) { // [message, step, good, delay]
  if (r.kind === 'db') return [['Starting database.', 0, 0, 500], ['Creating directories.', 0, 0, 500], ['Directories created successfully.', 1, 0, 600], [`Pulling ${r.image} image.`, 1, 0, 1500], ['Database started.', 3, 1, 800]];
  const head = `Starting deployment of ${r.repo ? r.repo + ':' + r.branch : r.image} to ${r.server}.`;
  const tail = [['Rolling update started.', 2, 0, 600], ['New container started.', 2, 0, 700], ['Waiting for healthcheck to pass on the new container.', 3, 0, 900], ['Attempt 1 of 10 | Healthcheck status: "starting"', 3, 0, 1000], ['Attempt 2 of 10 | Healthcheck status: "healthy"', 3, 0, 300], ['New container is healthy.', 3, 1, 300], ['Removing old containers.', 3, 0, 400], ['Rolling update completed.', 3, 1, 300]];
  if (!r.repo) return [[head, 0, 0, 700], ['Pulling latest image (' + r.image + ') from the registry.', 1, 0, 1500], ...tail];
  const build = r.pack === 'Railpack' ? [['Generating Railpack build plan.', 1, 0, 800], ['Building docker image with Railpack.', 1, 0, 1900]] : r.pack === 'Static' ? [['Static deployment. Copying static assets to the image.', 1, 0, 1300]] : r.pack === 'Docker Compose' ? [['Pulling & building required images.', 1, 0, 1900]] : [['Building docker image started.', 1, 0, 1900]];
  return [[head, 0, 0, 600], ['Preparing container with helper image.', 0, 0, 700], [`Importing ${r.repo}:${r.branch} (commit sha ${d.sha}).`, 0, 0, 900], ...build, ['Building docker image completed.', 1, 0, 400], ...tail];
}
let timer = 0, seq = 0;
const sha = () => Array.from({ length: 7 }, () => '0123456789abcdef'[Math.random() * 16 | 0]).join('');
function deploy(r, where, msg, fresh) {
  clearTimeout(timer);
  if (S.run && S.run.d.status === 'In progress') finish(S.run, 'Cancelled');
  const d = { id: 'run' + ++seq, sha: sha(), msg, ago: 'Just now', took: '', status: 'In progress', lines: [] };
  if (r.kind === 'app') r.deploys.unshift(d);
  r.status = r.kind === 'app' && !fresh ? r.status : 'Starting';
  const run = S.run = { r, d, where, fresh, step: 0, t0: Date.now(), q: script(r, d) };
  S.float = 'open';
  const tick = () => {
    const [m, step, ok, wait] = run.q.shift();
    const l = { t: stamp(), m, ok }; d.lines.push(l); run.step = step;
    $$(`[data-log="${d.id}"]`).forEach(b => { b.insertAdjacentHTML('beforeend', line(l)); while (b.closest('.fb') && b.children.length > 9) b.firstChild.remove(); b.closest('.body') && filterLog(); });
    steps();
    timer = setTimeout(run.q.length ? tick : () => finish(run, 'Success'), wait);
  };
  timer = setTimeout(tick, 250);
}
function finish(run, status) {
  clearTimeout(timer);
  run.d.status = status; run.d.took = Math.max(1, Math.round((Date.now() - run.t0) / 1000)) + 's'; run.step = status === 'Success' ? 4 : run.step;
  if (status === 'Success') run.r.status = 'Running'; else { run.d.lines.push({ t: stamp(), m: 'Deployment cancelled by user, stopping execution.' }); if (run.fresh) run.r.status = 'Exited'; }
  render(); say(run.r.id + (status === 'Success' ? ' is running' : ': deployment cancelled'));
}
const steps = () => { const b = $('#steps'), i = S.run ? S.run.step : 0; if (b) [...b.children].forEach((c, n) => c.className = n < i ? 'done' : n === i ? 'now' : ''); };

/* ---------- Floating panel ---------- */
const pick = (id, label, icon, opts, sel) => `<span class="pick">${ic(icon)}<select id="${id}" aria-label="${label}">${opts.map(o => `<option ${o === sel ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>${ic('chevron-down')}</span>`;
const ENG = { PostgreSQL: 'postgres:17-alpine', MySQL: 'mysql:8', MariaDB: 'mariadb:11', MongoDB: 'mongo:7', Redis: 'redis:7.2', KeyDB: 'eqalpha/keydb:latest', Dragonfly: 'dragonfly:latest', ClickHouse: 'clickhouse-server:25.11' };
function float() {
  const run = S.run;
  if (S.float !== 'open') return `<button class="mini" data-act="new" data-k="mini">${run && run.d.status === 'In progress' ? dot('In progress') + 'Deploying ' + esc(run.r.id) : ic('plus') + 'New resource'}</button>`;
  if (run) {
    const done = run.d.status !== 'In progress', names = run.r.kind === 'db' ? ['Prepare', 'Pull', 'Start', 'Running'] : ['Clone', 'Build', 'Start', 'Healthcheck'];
    return `<div class="float" role="region" aria-label="Deployment"><div class="fh"><button class="seg1" aria-pressed="true" data-act="openrun" data-k="openrun">${ic('rocket')}Deployment</button><button class="seg1" data-act="another" data-k="another">${ic('plus')}New resource</button><button class="x" data-act="close" data-k="close" aria-label="Close panel">${ic('x')}</button></div>
    <div class="fb"><div class="rt">${ic(kindIcon(run.r))}<span class="cut1">${esc(run.r.id)}</span><span class="st">${dot(run.d.status)}${run.d.status}${done ? ' in ' + run.d.took : ''}</span></div><div class="stepsbar" id="steps">${names.map(n => `<span>${n}</span>`).join('')}</div>
    <div class="lines" data-log="${run.d.id}" aria-hidden="true">${run.d.lines.slice(-9).map(line).join('')}</div>
    <div class="ff">${done ? '' : `<button class="pill" data-act="cancel" data-k="fcancel">Cancel deployment</button>`}<button class="send" data-act="openrun" data-k="openrun2">${done ? 'Open ' + esc(run.r.id) : run.r.kind === 'db' ? 'Open database' : 'Open full log'}${ic('arrow-right')}</button></div></div></div>`;
  }
  const tab = (m, l, i) => `<button class="seg1" aria-pressed="${S.mode === m}" data-act="mode" data-i="${m}" data-k="m-${m}">${ic(i)}${l}</button>`;
  const srv = pick('f-server', 'Server', 'server', T().servers.filter(s => s.role !== 'Builds only').map(s => s.id), S.srv);
  const send = `<button class="send" data-act="send" data-k="send">Deploy${ic('arrow-up')}</button>`;
  const err = S.err ? `<p class="hint err" role="alert">${esc(S.err)}</p>` : '';
  const body = S.mode === 'git' ? `<label>Repository URL<input class="big" id="f-url" type="text" inputmode="url" autocomplete="off" spellcheck="false" value="${esc(S.url)}"></label>${err || '<p class="hint">It builds on your server, not on the panel.</p>'}<div class="ff">${pick('f-branch', 'Branch', 'git-branch', ['main', 'develop'], S.branch)}${pick('f-pack', 'Build pack', 'package', ['Railpack', 'Static', 'Dockerfile', 'Docker Compose'], S.pack)}${srv}${send}</div>`
    : S.mode === 'image' ? `<label>Image name<input class="big" id="f-img" type="text" autocomplete="off" spellcheck="false" value="${esc(S.img)}"></label>${err || '<p class="hint">From Docker Hub, GitHub or your own registry.</p>'}<div class="ff">${srv}${send}</div>`
    : `<span style="color:var(--ink3)">Database</span><div class="engines">${Object.keys(ENG).map(e => `<button data-act="engine" data-i="${e}" data-k="e-${e}" aria-pressed="${S.engine === e}">${e}</button>`).join('')}</div><div class="ff">${srv}${send}</div>`;
  return `<div class="float" role="region" aria-label="New resource"><div class="fh">${tab('git', 'Git<span>&nbsp;repository</span>', 'git-branch')}${tab('image', 'Docker image', 'container')}${tab('db', 'Database', 'database')}<button class="x" data-act="close" data-k="close" aria-label="Close panel">${ic('x')}</button></div><div class="fb">${body}</div></div>`;
}
function readForm() { const g = id => $('#' + id)?.value; S.url = g('f-url') ?? S.url; S.img = g('f-img') ?? S.img; S.branch = g('f-branch') ?? S.branch; S.pack = g('f-pack') ?? S.pack; S.srv = g('f-server') ?? S.srv; }
function send() {
  readForm(); S.err = '';
  const p = (S.v.p && proj(S.v.p)) || T().projects[0], e = (S.v.p && S.v.e) || 'production';
  const server = S.srv && T().servers.some(s => s.id === S.srv) ? S.srv : T().servers[0].id, tld = S.team ? 'example.org' : 'example.com';
  const free = n => { let i = 2, x = n; while (all().some(o => o.r.id === x)) x = n + '-' + i++; return x; };
  let r;
  if (S.mode === 'git') {
    const m = S.url.trim().match(/^(?:https?:\/\/)?[\w.-]+\.[a-z]{2,}\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
    if (!m) { S.err = 'Enter a repository URL, such as https://github.com/owner/repository.'; render('f-url'); return; }
    const id = free(m[2].toLowerCase()); r = app(id, m[1] + '/' + m[2], id + '.' + tld, server, S.pack || 'Railpack', S.branch || 'main');
  } else if (S.mode === 'image') {
    const m = S.img.trim().match(/^[\w.-]+(?::\d+)?(?:\/[\w.-]+)*(?::[\w.-]+)?$/);
    if (!m) { S.err = 'Enter an image name, such as ghcr.io/owner/image:tag.'; render('f-img'); return; }
    const id = free(S.img.trim().split('/').pop().split(':')[0].toLowerCase()); r = app(id, '', id + '.' + tld, server, 'Docker image'); r.image = S.img.trim();
  } else { r = db(free(S.engine.toLowerCase()), S.engine, ENG[S.engine], server); r.backups = false; }
  p.env[e].push(r); deploy(r, { team: S.team, p: p.id, e }, 'First deployment', true); render('openrun2');
}

/* ---------- Rendering and events ---------- */
let quiet = 0;
function render(focus) {
  const a = document.activeElement, key = focus || a?.dataset?.k || (a && $('#demo').contains(a) && a.id) || '', y = $('#body').scrollTop, same = render.v === JSON.stringify([S.team, S.v]);
  $('#side').innerHTML = side(); $('#crumbs').innerHTML = crumbs(); $('#tools').innerHTML = tools(); $('#body').innerHTML = (V[S.v.n] || V.dashboard)(); $('#float').innerHTML = float(); steps();
  $('#body').scrollTop = same ? y : 0; render.v = JSON.stringify([S.team, S.v]);
  const lg = $('#body [data-log]'); if (lg && S.run && lg.dataset.log === S.run.d.id) $('#body').scrollTop = 1e6;
  if (key) { const t = $$('#demo [data-k]').find(n => n.dataset.k === key) || document.getElementById(key) || $('#vt') || $('#body'); t.focus({ preventScroll: true }); if (t.matches('input[type=search],input.big')) t.setSelectionRange(t.value.length, t.value.length); }
  const n = $('#side [aria-current]'), s = $('#side'); if (n && s.scrollWidth > s.clientWidth) s.scrollLeft = n.offsetLeft - s.clientWidth / 2 + n.offsetWidth / 2;
}
let tt = 0; const say = m => { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(tt); tt = setTimeout(() => t.classList.remove('show'), 2600); };
const filterLog = () => { const q = $('#logq')?.value.toLowerCase() || ''; $$('#body [data-log] p').forEach(p => p.classList.toggle('off', !!q && !p.textContent.toLowerCase().includes(q))); };
const ACT = {
  team(i) { S.team = i === undefined ? 1 - S.team : +i; S.q = ''; S.term = null; S.valid = null; S.srv = undefined; S.v = { n: S.v.n === 'team' ? 'team' : 'dashboard' }; say('Switched to ' + T().name); },
  new() { S.float = 'open'; if (S.run && S.run.d.status !== 'In progress') S.run = null; },
  close() { readForm(); S.float = 'mini'; if (S.run && S.run.d.status !== 'In progress') S.run = null; },
  mode(i) { readForm(); S.mode = i; S.err = ''; }, engine(i) { readForm(); S.engine = i; }, send,
  another() { if (S.run && S.run.d.status === 'In progress') return say('Wait for this deployment, or cancel it'); S.run = null; },
  openrun() { const r = S.run; S.team = r.where.team; S.v = { n: 'resource', p: r.where.p, e: r.where.e, r: r.r.id, tab: r.r.kind === 'app' && r.d.status === 'In progress' ? 'Deployment Logs' : 'General', d: r.r.kind === 'app' && r.d.status === 'In progress' ? 0 : undefined }; S.float = 'mini'; if (r.d.status !== 'In progress') S.run = null; },
  cancel() { if (S.run) finish(S.run, 'Cancelled'); },
  redeploy() { const r = cur(); deploy(r, { team: S.team, p: S.v.p, e: S.v.e }, 'Redeploy', false); },
  start() { const r = cur(); if (r.kind === 'app' || r.kind === 'db') deploy(r, { team: S.team, p: S.v.p, e: S.v.e }, 'Redeploy', true); else ACT.restart(); },
  restart() { const r = cur(); r.status = r.status === 'Exited' ? 'Starting' : 'Restarting'; setTimeout(() => { r.status = 'Running'; render(); say(r.id + ' is running'); }, 1600); },
  stop() { const r = cur(); r.status = 'Exited'; say(r.id + ' stopped'); },
  validate() { S.valid = S.v.s; setTimeout(() => { if (!S.valid) return; S.valid = null; render(); say('Connection works'); }, 1800); },
  eye(i) { S.shown[i] = !S.shown[i]; }, chan(i) { channels[i][1] ^= 1; }, term(i) { S.term = S.term === i ? null : i; }, backup() { say('Backup started'); },
};
$('#demo').addEventListener('click', e => {
  const b = e.target.closest('[data-go],[data-act]'); if (!b || b.disabled) return;
  if (b.dataset.go) { S.v = JSON.parse(b.dataset.go); S.q = ''; if ($('#app').contains(b)) { readForm(); S.float = 'mini'; } render(); return; }
  const f = b.dataset.act; if (f === 'send') return send();
  ACT[f](b.dataset.i); render(f === 'close' ? 'mini' : f === 'new' ? (S.run ? 'openrun2' : 'm-' + S.mode) : f === 'redeploy' || f === 'start' ? 'openrun2' : undefined);
});
$('#demo').addEventListener('input', e => {
  if (e.target.id === 'find') { S.q = e.target.value; S.v = S.q.trim() ? { n: 'search' } : { n: 'dashboard' }; S.float = 'mini'; render(); }
  if (e.target.id === 'logq') filterLog();
});
$('#demo').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('.big')) { e.preventDefault(); send(); } if (e.key === 'Escape' && e.target.closest('.float')) { ACT.close(); render('mini'); } });
addEventListener('click', e => {
  const j = e.target.closest('[data-jump]')?.dataset.jump; if (!j) return;
  if (j === 'servers') { S.v = { n: 'servers' }; S.float = 'mini'; } if (j === 'team') { S.v = { n: 'team' }; S.float = 'mini'; }
  if (j === 'project') { S.team = 0; S.v = { n: 'project', p: 'shop', e: 'production' }; S.float = 'mini'; }
  if (j === 'deploy') { S.float = 'open'; if (!S.run || S.run.d.status !== 'In progress') { S.run = null; S.mode = 'git'; S.url = 'https://github.com/acme/docs'; $('#float').innerHTML = ''; send(); } }
  render(j === 'deploy' ? 'openrun2' : 'vt'); $('#demo').scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: 'start' });
});
render();

/* ---------- The rest of the page ---------- */
const press = (g, b) => $$('button', g).forEach(x => x.setAttribute('aria-pressed', x === b));
$('#idle').onclick = e => { const b = e.target.closest('button'); if (!b) return; press($('#idle'), b); $('#arch').dataset.idle = b.dataset.idle; $('#edge-note').textContent = b.dataset.idle === '1' ? 'No requests, so no CPU time is used.' : 'Workers start on the request and reach your server.'; };
const CL = '<img class="cl" src="/coolify-logo.svg" alt="" width="24" height="24">', usd = n => '$' + n.toLocaleString('en-US');
const cost = (n, say) => {
  const more = n - 2, extra = more * 3, sum = 5 + extra;
  document.querySelectorAll('[data-more]').forEach(d => { d.textContent = more ? `${more} more servers` : 'No extra servers'; });
  $('#sum-x').textContent = more ? `${more} × $3 = ` : ''; $('#sum-m').textContent = usd(extra); $('#sum-t').textContent = usd(sum);
  if (say) $('#sum-say').textContent = `With ${n} servers you pay Freeploy $0 a month, or Coolify Cloud ${usd(sum)} a month.`;
};
$('#servers').onclick = e => { const b = e.target.closest('button'); if (b) { press($('#servers'), b); cost(+b.dataset.n, true); } }; cost(10);
const SVC = [["Productivity",["affine","alexandrie","appflowy","appsmith","babybuddy","bento-pdf","codimd","dashy","docmost","documenso","docuseal","docuseal-with-postgres","dolibarr","easyappointments","espocrm","excalidraw","fider","firefox","fizzy","formbricks","getoutline","glance","grist","grocy","heimdall","heyform","hi-events","homarr","homebox","homepage","jitsi","joplin","karakeep","kimai","leantime","libreoffice","limesurvey","linkwarden","lowcoder","mealie","memos","nocodb","obsidian","odoo","opnform","orbit","organizr","pairdrop","paperless","penpot","penpot-with-s3","plane","rallly","reactive-resume","readeck","redlib","redmine","ryot","shlink","silverbullet","slash","snipe-it","stirling-pdf","teable","tolgee","triliumnext","twenty","vikunja","vikunja-with-postgresql","weblate","yamtrack","yamtrack-with-postgresql"]],["Developer tools",["browserless","cloudbeaver","code-server","databasus","docker-registry","dozzle","dozzle-with-auth","drizzle-gateway","executor","gitea-runner","github-runner","gotenberg","hoppscotch","it-tools","jean","jupyter-notebook-python","librespeed","marim","nexus","nexus-arm","nocobase","pgbackweb","portainer","rivet-engine","termix","unleash-with-postgresql","unleash-without-database","vert","wings"]],["Media",["audiobookshelf","calibre-web","calibre-web-automated-book-downloader","cap","castopod","emby","ente-photos","ente-photos-with-s3","fileflows","imgcompress","immich","jellyfin","lidar","metube","navidrome","next-image-transformation","overseerr","peertube","plex","prowlarr","pterodactyl-panel","pterodactyl-with-wings","qbittorrent","radarr","sonarr","transmission","zipline"]],["AI",["9router","anythingllm","argilla","chroma","dify","docling","engram","flowise","flowise-with-databases","hermes-agent","hermes-agent-with-webui","honcho","labelstudio","langflow","langfuse","librechat","libretranslate","litellm","lobe-chat","mindsdb","ollama-with-open-webui","open-webui","openclaw","spacebot","unstructured","weaviate"]],["Monitoring",["beszel","beszel-agent","bugsink","changedetection","checkmate","elasticsearch-with-kibana","glances","glitchtip","grafana","grafana-with-postgresql","healthchecks","openobserve","sessy","signoz","statusnook","traccar","uptime-kuma","uptime-kuma-with-mariadb","uptime-kuma-with-mysql","web-check"]],["CMS",["bookstack","classicpress-with-mariadb","classicpress-with-mysql","classicpress-without-database","cockpit","directus","directus-with-postgresql","dokuwiki","drupal-with-postgresql","ghost","joomla-with-mariadb","mediawiki","nitropage","nitropage-with-postgresql","wikijs","wordpress-with-mariadb","wordpress-with-mysql","wordpress-with-openlitespeed","wordpress-without-database"]],["Automation",["activepieces","apprise-api","budibase","cloudflare-ddns","diun","esphome","hatchet","home-assistant","inngest","mage-ai","n8n","n8n-with-postgres-and-worker","n8n-with-postgres-worker-and-ai-assistant","n8n-with-postgresql","prefect","trigger","windmill"]],["Backend",["appwrite","bitcoin-core","bluesky-pds","celld","convert","convex","electricsql","evolution-api","flipt","kuzzle","martin","pocketbase","strapi","supabase","trailbase","zero"]],["Messaging",["buzz","gotify","gowa","matrix-synapse-with-postgresql","matrix-synapse-with-sqlite","mattermost","mosquitto","nodebb","ntfy","once-campfire","openwa","openwa-with-postgresql-and-redis","rabbitmq","rocketchat","soketi"]],["Storage",["chibisafe","cloudreve","duplicati","filebrowser","garage","nextcloud","nextcloud-with-mariadb","nextcloud-with-mysql","nextcloud-with-postgres","obsidian-livesync","pydio-cell","seafile","seaweedfs","sftpgo","syncthing"]],["Git",["forgejo","forgejo-with-mariadb","forgejo-with-mysql","forgejo-with-postgresql","forgejo-with-runner","forgejo-with-runner-with-mariadb","forgejo-with-runner-with-mysql","forgejo-with-runner-with-postgresql","gitea","gitea-with-mariadb","gitea-with-mysql","gitea-with-postgresql","gitlab","onedev"]],["Analytics",["embystat","goatcounter","metabase","mixpost","openpanel","postiz","rybbit","sequin","superset-with-postgresql","swetrix","umami","wakapi"]],["Auth",["authentik","keycloak","keycloak-with-postgres","logto","passbolt","pocket-id","pocket-id-with-postgresql","supertokens-with-mysql","supertokens-with-postgresql","vaultwarden"]],["Security",["cap-captcha","cryptgeon","cyberchef","faraday","infisical","onetimesecret","privatebin","vault"]],["Database",["autobase","deno-kv","influxdb","pgadmin","phpmyadmin","qdrant","redis-insight"]],["Email",["bulwark","listmonk","mailpit","open-archiver","plunk","stalwart","usesend"]],["RSS",["freshrss","freshrss-with-mariadb","freshrss-with-mysql","freshrss-with-postgresql","linkding","linkding-plus","miniflux"]],["Finance",["actualbudget","firefly","invoice-ninja","paymenter","sure"]],["Games",["foundryvtt","minecraft","palworld","satisfactory","terraria-server"]],["Proxy",["cloudflared","neon-ws-proxy","newt-pangolin","pi-hole","proxyscotch"]],["Search",["elasticsearch","meilisearch","searxng","typesense","whoogle"]],["VPN",["netbird","netbird-client","netbird-proxy","wireguard-easy"]],["Helpdesk",["chatwoot","freescout","glpi"]],["Networking",["emqx-enterprise","tailscale-client"]],["Other",["grimmory","portabase"]],["Api",["newapi"]],["CI",["jenkins"]],["Communication",["soju"]],["Documentation",["siyuan"]],["Family",["gramps-web"]],["Health",["sparkyfitness"]],["Mcp",["metamcp"]]];
const flatSvc = SVC.flatMap(([c, ns]) => ns.map(n => [n, c])), star = ['supabase', 'n8n', 'umami', 'uptime-kuma', 'appwrite', 'ollama-with-open-webui', 'nextcloud', 'ghost', 'gitea', 'plausible', 'metabase', 'grafana', 'vaultwarden', 'immich', 'directus', 'minio', 'meilisearch', 'authentik', 'posthog', 'listmonk', 'mattermost', 'keycloak', 'jenkins', 'chatwoot'];
const svcList = q => { q = q.trim().toLowerCase(); const hit = q ? flatSvc.filter(([n, c]) => (n + ' ' + c).toLowerCase().includes(q)) : [...star.map(s => flatSvc.find(f => f[0] === s)).filter(Boolean), ...flatSvc.filter(f => !star.includes(f[0]))]; $('#svc-list').innerHTML = hit.map(([n, c]) => `<li>${esc(n)}${q ? `<em>${esc(c)}</em>` : ''}</li>`).join(''); $('#svc-n').textContent = q ? (hit.length ? hit.length + (hit.length === 1 ? ' service' : ' services') : 'No service by that name. A Compose file works too.') : ''; };
$('#svc-q').oninput = e => svcList(e.target.value); svcList('');
}
