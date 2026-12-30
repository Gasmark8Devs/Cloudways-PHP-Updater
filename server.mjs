// Local Cloudways PHP version viewer/updater. Run: npm start
import http from 'node:http';
import { readFile, appendFile, writeFile, rename } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API = process.env.CLOUDWAYS_API || 'https://api.cloudways.com/api/v2';
const TOKEN = process.env.CLOUDWAYS_TOKEN;
const PORT = Number(process.env.PORT || 4747);
const LOG = process.env.CHANGE_LOG || new URL('./changes.jsonl', import.meta.url);
const CACHE = process.env.CACHE_FILE || fileURLToPath(new URL('./cache.json', import.meta.url));
const POLL_MS = Number(process.env.POLL_MS || 5000);
const JOB_TIMEOUT_MS = 30 * 60_000; // Cloudways usually takes 3 to 5 minutes

// Shown in the console and on the page. Never pass the token or whole responses here.
const activity = [];
function log(text) {
  const line = `${new Date().toLocaleTimeString()}  ${text}`;
  console.log(line);
  activity.push(line);
  if (activity.length > 300) activity.shift();
}
const since = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };

// Cloudways allows 100 requests/minute, counted separately per endpoint; stay under it.
const sent = new Map();
async function rateLimit(path) {
  const endpoint = path.split('?')[0].replace(/\/[^/]*\d[^/]*/g, '/:id');
  if (!sent.has(endpoint)) sent.set(endpoint, []);
  const times = sent.get(endpoint);
  for (;;) {
    const now = Date.now();
    while (times.length && now - times[0] > 60_000) times.shift();
    if (times.length < 90) return void times.push(now);
    await sleep(times[0] + 60_050 - now);
  }
}

async function pool(items, work, size = 10) {
  const queue = items.values();
  await Promise.all(Array.from({ length: size }, async () => { for (const item of queue) await work(item); }));
}

async function cw(path, form) {
  for (let attempt = 0; ; attempt++) {
    await rateLimit(path);
    const res = await fetch(API + path, {
      method: form ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' },
      body: form && new URLSearchParams(form),
      signal: AbortSignal.timeout(60_000),
    });
    // Only reads are retried: a repeated POST could start a second change.
    if (res.status === 429 && !form && attempt < 5) { log(`Cloudways rate limit on ${path.split('?')[0]}, retrying in 15s`); await sleep(15_000); continue; }
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { /* handled below */ }
    if (!res.ok || !body) {
      const why = body?.message || body?.error_description || body?.error || 'unexpected response';
      const hint = res.status === 401 ? ' (check CLOUDWAYS_TOKEN)' : res.status === 403 ? ' (token scope may not allow this)' : '';
      const message = `Cloudways ${res.status}: ${typeof why === 'string' ? why : JSON.stringify(why)}${hint}`;
      log(`${form ? 'POST' : 'GET'} ${path} failed. ${message}`);
      throw new Error(message);
    }
    return body;
  }
}

async function paged(path, key, filter = '') {
  const all = [];
  for (let page = 1, last = 1; page <= last; page++) {
    const { data } = await cw(`${path}?page=${page}&limit=100${filter}`);
    all.push(...data[key]);
    last = Number(data.pagination?.last_page) || 1;
  }
  return all;
}

export function opState(op) {
  const done = String(op?.is_completed);
  if (done === '1' || done === 'true') return 'completed';
  if (done === '-1' || /fail|error/i.test(`${op?.status} ${op?.message}`)) return 'failed';
  return 'running';
}

// php_version is returned here but is missing from the Cloudways docs.
async function readPhp(app) {
  try {
    const { php_version } = await cw(`/app/get_settings_value?server_id=${app.serverId}&app_id=${app.id}`);
    if (!/^\d\.\d$/.test(php_version ?? '')) throw new Error('Cloudways returned no PHP version');
    app.php = php_version;
    delete app.error;
  } catch (e) {
    app.php = null;
    app.error = e.message;
  }
}

// Saved to CACHE after each server. No credentials are kept. app.php null = could not be read.
let state = { servers: [], apps: [] };
let scanningId = null, scanLeft = 0, scanError = null;
const jobs = new Map(); // appId -> latest change

let saving = Promise.resolve();
function save() {
  return (saving = saving.catch(() => {}).then(async () => {
    await writeFile(`${CACHE}.tmp`, JSON.stringify(state));
    await rename(`${CACHE}.tmp`, CACHE); // a crash mid-write can't corrupt the cache
  }));
}

async function scanServer(server, packages) {
  const next = { ...server, versions: [], php: null, platform: null };
  delete next.error;
  const midChange = new Set([...jobs.values()].filter(j => j.state === 'running').map(j => j.appId));
  let apps;
  const readSettings = async () => {
    const { settings } = await cw(`/server/manage/settings?server_id=${server.id}`);
    next.php = settings.package_versions.php;
    next.platform = settings.package_versions.platform;
    next.versions = Object.keys(packages.php[next.platform] ?? {}).filter(v => /^\d\.\d$/.test(v) && Number(v) >= 7.4).sort();
  };
  const readApps = async () => {
    const list = (await paged('/apps/flexible', 'apps', `&server_id=${server.id}`)).map(a => ({
      id: String(a.id), serverId: server.id, label: a.label, type: a.application,
      domain: a.cname || a.app_fqdn, staging: Number(a.is_staging) === 1,
    })).sort((a, b) => a.label.localeCompare(b.label));
    await pool(list, readPhp);
    apps = list;
    next.readAt = new Date().toISOString();
  };
  for (const { reason } of await Promise.allSettled([readSettings(), readApps()])) if (reason) next.error = reason.message;
  state.servers = state.servers.map(s => (s.id === server.id ? next : s));
  if (apps) {
    state.apps = [...state.apps.filter(a => a.serverId !== server.id), ...apps];
    await pool(apps.filter(a => midChange.has(a.id)), readPhp); // may have changed while being read
  }
  await save();
}

// which: 'all', 'missing' (servers never read), or one server id
async function scan(which) {
  let [rawServers, { packages }] = await Promise.all([paged('/servers', 'servers'), cw('/packages')]);
  const old = new Map(state.servers.map(s => [s.id, s]));
  state.servers = rawServers.map(s => ({
    versions: [], ...old.get(String(s.id)),
    id: String(s.id), label: s.label, status: s.status, ip: s.public_ip, multiPhp: Number(s.is_multi_php_supported) === 1,
  })).sort((a, b) => a.label.localeCompare(b.label));
  const ids = new Set(state.servers.map(s => s.id));
  state.apps = state.apps.filter(a => ids.has(a.serverId));
  const todo = state.servers.filter(s => which === 'all' || (which === 'missing' ? !s.readAt : s.id === which));
  scanLeft = todo.length;
  for (const s of todo) {
    scanningId = s.id;
    await scanServer(s, packages);
    log(`Read ${s.label}: ${state.apps.filter(a => a.serverId === s.id).length} apps`);
    scanLeft--;
    scanningId = 'list';
    startNext(s.id); // the queue waits while its server is being read
  }
  await save();
}

function startScan(which) {
  if (scanningId) return;
  scanningId = 'list';
  scanError = null;
  scan(which).catch(e => { log(`Scan failed. ${e.message}`); scanError = e.message; }).finally(() => {
    scanningId = null;
    scanLeft = 0;
    for (const j of [...jobs.values()]) if (j.state === 'queued') startNext(j.serverId);
  });
}

export function checkUpdate({ appId, to }, st, running, busyServer) {
  const app = st.apps.find(a => a.id === appId);
  const server = app && st.servers.find(s => s.id === app.serverId);
  if (!server) return 'Unknown app: rescan first';
  if (running) return 'A change is already running or queued for this app';
  if (busyServer === server.id) return 'This server is being rescanned. Try again when it finishes';
  if (server.status !== 'running') return 'Server is not running';
  if (!server.multiPhp) return 'This server does not support per-app PHP';
  if (!app.php) return 'Current PHP version is not known yet';
  if (!server.versions.includes(to)) return `PHP ${to} is not available on this server`;
  if (app.php === to) return 'App is already on that version';
  return null;
}

async function runJob(job) {
  // job.state changes last, so the page never sees "completed" with the old version
  let outcome = 'running';
  const record = () => appendFile(LOG, JSON.stringify({ ...job, state: outcome, at: new Date().toISOString() }) + '\n');
  const name = `${job.label} (${job.from} to ${job.to})`;
  try {
    if (!job.operationId) {
      log(`${name}: sending to Cloudways`);
      let res;
      for (const giveUp = Date.now() + JOB_TIMEOUT_MS; !res;) {
        try { res = await cw(`/apps/${job.appId}/php/version`, { server_id: job.serverId, old_version: job.from, version: job.to }); }
        catch (e) { // refused outright, so sending again can't start it twice
          if (!/already in progress for this server/i.test(e.message) || Date.now() > giveUp) throw e;
          job.message = 'Server is busy with another operation. Trying again until it is free';
          await sleep(POLL_MS * 3);
        }
      }
      if (!res.operation_id) throw new Error(`Cloudways did not start the change: ${res.message || JSON.stringify(res)}`);
      job.operationId = String(res.operation_id);
      job.message = 'Accepted by Cloudways';
      await record();
      log(`${name}: accepted, operation ${job.operationId}`);
    } else log(`${name}: resuming, operation ${job.operationId}`);
    const deadline = Date.now() + JOB_TIMEOUT_MS;
    let misses = 0, logged = 0;
    while (outcome === 'running') {
      if (Date.now() > deadline) throw new Error('No result after 30 minutes. Check the Cloudways dashboard');
      await sleep(POLL_MS);
      let operation;
      try { ({ operation } = await cw(`/operation/${job.operationId}`)); misses = 0; }
      catch (e) { if (++misses >= 5) throw new Error(`Lost track of the change. Check the Cloudways dashboard. ${e.message}`); continue; }
      const message = operation?.message || operation?.status;
      outcome = opState(operation);
      if (outcome === 'running' && (message !== job.message || Date.now() - logged > 30_000)) {
        log(`${name}: Cloudways says "${message}", ${since(job.startedAt)} so far`);
        logged = Date.now();
      }
      job.message = message;
    }
    if (outcome === 'failed') { // the first failure message is generic; the real reason follows shortly
      await sleep(POLL_MS * 2);
      const { operation } = await cw(`/operation/${job.operationId}`).catch(() => ({}));
      job.message = operation?.message || job.message;
    }
  } catch (e) {
    outcome = 'failed';
    job.message = e.message;
  }
  await record();
  const app = state.apps.find(a => a.id === job.appId); // looked up late: a rescan may have replaced the list
  if (app) {
    await readPhp(app);
    await save();
  }
  log(`${name}: ${outcome} after ${since(job.startedAt)}${outcome === 'failed' ? `. ${job.message}` : ''}. Cloudways now reports PHP ${app?.php ?? 'unknown'}`);
  job.state = outcome;
}

function startJob(job) {
  jobs.set(job.appId, job);
  runJob(job).catch(e => { job.state = 'failed'; job.message = `Could not record the result: ${e.message}`; log(`${job.label}: ${job.message}`); })
    .finally(() => startNext(job.serverId));
}

// One change at a time per server, in the order they were added. Servers run side by side.
// Queued changes live in memory only: closing the app drops them, so nothing is sent unexpectedly later.
function startNext(serverId) {
  const mine = [...jobs.values()].filter(j => j.serverId === serverId);
  if (scanningId === serverId || mine.some(j => j.state === 'running')) return;
  for (const job of mine.filter(j => j.state === 'queued')) {
    const app = state.apps.find(a => a.id === job.appId);
    const problem = checkUpdate(job, state) // things may have changed while it waited
      || (app.php !== job.from && `App is now on PHP ${app.php}, not ${job.from}. Nothing was sent`);
    if (!problem) {
      Object.assign(job, { state: 'running', message: 'Sending', startedAt: Date.now() });
      return startJob(job);
    }
    Object.assign(job, { state: 'failed', message: problem });
    log(`${job.label} (${job.from} to ${job.to}): not sent. ${problem}`);
  }
}

// Pick up changes Cloudways was still working on when this app was last closed.
async function resumeJobs() {
  const text = await readFile(LOG, 'utf8').catch(() => '');
  const open = new Map();
  for (const line of text.split('\n').filter(Boolean)) {
    const e = JSON.parse(line);
    if (e.state === 'running') open.set(e.operationId, e); else open.delete(e.operationId);
  }
  for (const { at, ...e } of open.values()) {
    const serverId = e.serverId ?? state.apps.find(a => a.id === e.appId)?.serverId; // older log lines lack it
    startJob({ ...e, serverId, startedAt: e.startedAt ?? Date.parse(at) });
  }
}

async function readJson(req) {
  let text = '';
  for await (const chunk of req) if ((text += chunk).length > 10_000) throw new Error('Request too large');
  return JSON.parse(text);
}

const server = http.createServer(async (req, res) => {
  const send = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  try {
    // Other websites open in this browser must not reach this app (DNS rebinding, CSRF).
    const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
    if (!hosts.includes(req.headers.host)) return send(403, { error: 'Bad host' });
    if (req.method === 'POST' && !hosts.some(h => req.headers.origin === `http://${h}`)) return send(403, { error: 'Bad origin' });

    const route = `${req.method} ${req.url}`;
    if (route === 'GET /') {
      const html = await readFile(new URL('./index.html', import.meta.url));
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' }).end(html);
    }
    if (route === 'GET /api/state') return send(200, { ...state, jobs: [...jobs.values()], scanningId, scanLeft, scanError, activity });
    if (route === 'POST /api/scan') {
      const { serverId } = await readJson(req);
      startScan(serverId ? String(serverId) : 'all');
      return send(202, {});
    }
    if (route === 'POST /api/update') {
      const { appId, to } = await readJson(req);
      const problem = checkUpdate({ appId, to }, state, ['running', 'queued'].includes(jobs.get(appId)?.state), scanningId);
      if (problem) return send(400, { error: problem });
      const app = state.apps.find(a => a.id === appId);
      const job = { appId, serverId: app.serverId, label: app.label, from: app.php, to, state: 'queued', message: 'Waiting' };
      jobs.delete(appId); // so it joins the end of the queue
      jobs.set(appId, job);
      startNext(app.serverId);
      if (job.state === 'queued') log(`${job.label} (${job.from} to ${job.to}): queued`);
      return send(202, job);
    }
    if (route === 'POST /api/cancel') {
      const { appId } = await readJson(req);
      const job = jobs.get(appId);
      if (job?.state !== 'queued') return send(400, { error: 'That change is no longer waiting, so it cannot be cancelled' });
      jobs.delete(appId);
      log(`${job.label} (${job.from} to ${job.to}): removed from the queue`);
      return send(200, {});
    }
    send(404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    send(500, { error: e.message });
  }
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!TOKEN) {
    console.error('Missing CLOUDWAYS_TOKEN. Copy .env.example to .env and paste your Cloudways access token.');
    process.exit(1);
  }
  try { state = JSON.parse(await readFile(CACHE, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') console.error(`Ignoring unreadable cache: ${e.message}`);
  }
  server.on('error', e => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. This app may already be running: http://localhost:${PORT}` : e);
    process.exit(1);
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Open http://localhost:${PORT}`);
    resumeJobs();
    if (!state.servers.length || state.servers.some(s => !s.readAt)) startScan('missing');
  });
}
