// Stand-in for the Cloudways API, shaped like the documented samples. `node fake-cloudways.mjs` serves it on :4800.
import http from 'node:http';

export function fake() {
  const servers = [
    { id: 1, label: 'Client sites', status: 'running', public_ip: '192.0.2.1', is_multi_php_supported: 1, master_password: 'SECRET' },
    { id: 2, label: 'Old server', status: 'running', public_ip: '192.0.2.2', is_multi_php_supported: 0 },
    { id: 3, label: 'Stopped server', status: 'stopped', public_ip: '192.0.2.3', is_multi_php_supported: 1 },
  ];
  const app = (id, server_id, label, extra) => ({ id: String(id), server_id: String(server_id), label, application: 'wordpress', app_fqdn: `wordpress-${server_id}-${id}.cloudwaysapps.com`, cname: '', is_staging: false, sys_password: 'SECRET', ...extra });
  const apps = [
    app(11, 1, 'Already on 8.2', { php: '8.2', cname: 'www.example.org' }),
    app(12, 1, 'On the default'), app(13, 1, 'Update fails', { is_staging: '1' }),
    app(21, 2, 'On the old server'), app(31, 3, '<img src=x onerror=alert(1)>'),
  ];
  const php = Object.fromEntries(['7.0', '7.4', '8.1', '8.2', '8.3', '8.4'].map(v => [v, `PHP ${v}`]));
  const ops = new Map(), posts = [], hits = [], busy = { left: 0 }; // busy.left = how many changes to refuse

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    const send = (b, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(b));
    hits.push(p);
    if (req.headers.authorization !== 'Bearer fake') return send({ message: 'Unauthenticated.' }, 401);
    if (p === '/servers') return send({ data: { servers, pagination: { last_page: 1 } } });
    if (p === '/apps/flexible') { // two per page
      const page = Number(url.searchParams.get('page')), mine = apps.filter(a => a.server_id === url.searchParams.get('server_id'));
      return send({ data: { apps: mine.slice(page * 2 - 2, page * 2).map(({ php, ...a }) => a), pagination: { last_page: Math.ceil(mine.length / 2) } } });
    }
    if (p === '/packages') return send({ packages: { php: { debian12: php, debian10: php } } });
    if (p === '/server/manage/settings') {
      const id = url.searchParams.get('server_id');
      if (id === '3') return send({ message: 'Server is stopped' }, 422);
      return send({ settings: { package_versions: { php: id === '2' ? '7.4' : '8.1', platform: id === '2' ? 'debian10' : 'debian12' } } });
    }
    if (p === '/app/get_settings_value') {
      const a = apps.find(x => x.id === url.searchParams.get('app_id'));
      if (a.server_id === '3') return send({ message: 'Server is stopped' }, 422);
      return send({ status: true, application_id: a.id, php_direct_execution: 0, php_version: a.php ?? (a.server_id === '2' ? '7.4' : '8.1') });
    }
    let m;
    if ((m = /^\/apps\/(\d+)\/php\/version$/.exec(p)) && req.method === 'POST') {
      if (busy.left > 0 && busy.left--) return send({ message: 'An operation is already in progress for this server' }, 422);
      let body = '';
      for await (const c of req) body += c;
      const form = Object.fromEntries(new URLSearchParams(body));
      posts.push({ path: p, ...form });
      ops.set(`flex-${m[1]}`, { id: m[1], to: form.version, polls: 0 });
      return send({ status: true, operation_id: `flex-${m[1]}` });
    }
    if ((m = /^\/operation\/(.+)$/.exec(p))) {
      const op = ops.get(m[1]);
      if (++op.polls < 4) return send({ operation: { is_completed: '0', message: 'Process is initiated' } });
      if (op.id === '13') return send({ operation: { is_completed: '-1', message: 'Could not switch PHP' } });
      apps.find(x => x.id === op.id).php = op.to;
      return send({ operation: { is_completed: '1', message: 'Done' } });
    }
    send({ message: 'Not found' }, 404);
  });
  return { server, posts, hits, busy };
}

if (import.meta.main) fake().server.listen(4800, '127.0.0.1', () => console.log('Fake Cloudways on http://127.0.0.1:4800'));
