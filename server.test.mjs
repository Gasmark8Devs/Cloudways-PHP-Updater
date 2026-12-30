// End-to-end check against a fake Cloudways API.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { opState, checkUpdate } from './server.mjs';
import { fake } from './fake-cloudways.mjs';

test('opState', () => {
  assert.equal(opState({ is_completed: '1' }), 'completed');
  assert.equal(opState({ is_completed: '0', status: 'Process is initiated' }), 'running');
  assert.equal(opState({ is_completed: '-1' }), 'failed');
  assert.equal(opState({ is_completed: '0', message: 'Operation failed' }), 'failed');
});

test('checkUpdate rejects unsafe changes', () => {
  const st = { servers: [{ id: '1', status: 'running', multiPhp: true, versions: ['8.1', '8.3'] }], apps: [{ id: 'a', serverId: '1', php: '8.1' }] };
  const go = (r, s = st, busy) => checkUpdate({ appId: 'a', to: '8.3', ...r }, s, busy);
  assert.equal(go({}), null);
  assert.match(go({ to: '9.9' }), /not available/);
  assert.match(go({ to: '8.1' }), /already/);
  assert.match(go({}, { ...st, apps: [{ ...st.apps[0], php: undefined }] }), /not known/);
  assert.match(go({ appId: 'x' }), /Unknown/);
  assert.match(checkUpdate({ appId: 'a', to: '8.3' }, st, false, '1'), /being rescanned/);
  assert.match(go({}, st, true), /already running/);
  assert.match(go({}, { ...st, servers: [{ ...st.servers[0], multiPhp: false }] }), /does not support/);
});

test('scan, update, and log', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cwphp-'));
  const { server: cloud, posts, hits, busy } = fake();
  await new Promise(r => cloud.listen(0, '127.0.0.1', r));
  const PORT = '4799', base = `http://localhost:${PORT}`, log = join(dir, 'log.jsonl');
  let child;
  const launch = async () => {
    child = spawn(process.execPath, ['server.mjs'], {
    cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT, POLL_MS: '50', CHANGE_LOG: log, CACHE_FILE: join(dir, 'cache.json'), CLOUDWAYS_TOKEN: 'fake', CLOUDWAYS_API: `http://127.0.0.1:${cloud.address().port}` },
  });
  await new Promise(r => child.stdout.once('data', r));
  };
  t.after(async () => { child.kill(); cloud.close(); cloud.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  await launch();

  const post = (path, body, origin = base) => fetch(base + path, { method: 'POST', headers: { origin }, body: JSON.stringify(body) });
  const until = async done => {
    for (let i = 0; i < 100; i++) {
      const st = await (await fetch(`${base}/api/state`)).json();
      if (done(st)) return st;
      await sleep(50);
    }
    throw new Error('timed out');
  };
  const idle = st => !st.scanningId && st.servers.length;
  const scan = await until(idle); // starts by itself with no cache
  const app = (st, id) => st.apps.find(a => a.id === id);
  assert.equal(scan.servers.length, 3);
  assert.equal(scan.apps.length, 5, 'both pages are read');
  assert.equal(app(scan, '11').php, '8.2');
  assert.equal(app(scan, '12').php, '8.1');
  assert.equal(app(scan, '31').php, null);
  assert.match(app(scan, '31').error, /stopped/);
  assert.ok(!JSON.stringify(scan).includes('SECRET'), 'credentials never reach the browser');

  const update = (appId, to, origin) => post('/api/update', { appId, to }, origin);
  assert.equal((await update('12', '8.3', 'https://evil.example')).status, 403);
  assert.equal((await update('12', '5.6')).status, 400);
  assert.equal(posts.length, 0);

  const finish = async id => {
    const st = await until(st => st.jobs.find(j => j.appId === id).state !== 'running');
    return [st.jobs.find(j => j.appId === id).state, app(st, id).php];
  };
  assert.equal((await update('12', '8.3')).status, 202);
  assert.deepEqual(await finish('12'), ['completed', '8.3'], 're-read from Cloudways');
  assert.deepEqual(posts[0], { path: '/apps/12/php/version', server_id: '1', old_version: '8.1', version: '8.3' });

  await update('13', '8.3');
  assert.deepEqual(await finish('13'), ['failed', '8.1']);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 4);

  const st0 = await until(() => true);
  assert.ok(st0.activity.some(l => /Update fails.*failed.*Could not switch PHP/.test(l)), 'failures are explained in the log');
  assert.ok(!st0.activity.join().includes('fake'), 'token is never logged');

  // Relaunch: everything comes from the cache, with no Cloudways calls.
  child.kill();
  await new Promise(r => child.once('exit', r));
  hits.length = 0;
  await launch();
  const cached = await until(() => true);
  assert.equal(cached.apps.length, 5);
  assert.equal(app(cached, '12').php, '8.3', 'updates are cached too');
  assert.equal(cached.scanningId, null);
  assert.equal(hits.length, 0);

  // One server can be rescanned alone.
  await post('/api/scan', { serverId: '2' });
  const one = await until(idle);
  assert.equal(one.apps.length, 5);
  assert.equal(hits.filter(p => p === '/app/get_settings_value').length, 1);

  // Closed mid-change: the next launch follows it to the end without sending it again.
  posts.length = 0;
  await update('11', '8.4');
  while (!(await readFile(log, 'utf8')).includes('flex-11')) await sleep(5);
  child.kill();
  await new Promise(r => child.once('exit', r));
  await launch();
  await until(st => st.jobs.some(j => j.appId === '11'));
  assert.deepEqual(await finish('11'), ['completed', '8.4']);
  assert.equal(posts.length, 1);

  // Same-server changes run one at a time in order, survive a rescan and a failure, and can be cancelled while waiting.
  posts.length = 0;
  busy.left = 2; // something else is using the server, so the first change has to wait
  for (const [id, to] of [['13', '8.3'], ['12', '8.4'], ['11', '8.3']]) assert.equal((await update(id, to)).status, 202);
  assert.equal((await update('12', '8.2')).status, 400, 'no second change while queued');
  assert.equal((await post('/api/cancel', { appId: '11' })).status, 200);
  assert.equal((await post('/api/cancel', { appId: '13' })).status, 400, 'already sent');
  await post('/api/scan', { serverId: '1' });
  let sawQueued = false;
  const end = await until(st => {
    assert.ok(st.jobs.filter(j => j.state === 'running').length <= 1, 'one at a time');
    sawQueued ||= st.jobs.some(j => j.state === 'queued');
    return !st.scanningId && st.jobs.every(j => j.state !== 'running' && j.state !== 'queued');
  });
  assert.ok(sawQueued);
  assert.equal(busy.left, 0);
  assert.deepEqual(posts.map(p => p.path), ['/apps/13/php/version', '/apps/12/php/version']);
  assert.equal(app(end, '12').php, '8.4');
  assert.equal(app(end, '11').php, '8.4', 'cancelled change was never sent');
});
