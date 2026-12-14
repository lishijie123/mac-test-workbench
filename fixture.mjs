// Deterministic loopback API for the demo. No disk writes or external services.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

export async function startFixture({ testRoutes = false } = {}) {
  const token = randomBytes(20).toString('hex');
  const server = createServer(async (req, res) => {
    function send(status, data, extra = {}) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
      res.end(JSON.stringify(data));
    }
    const route = req.method + ' ' + req.url.split('?')[0];
    try {
      if (route === 'GET /health') return send(200, { ok: true });
      if (route === 'POST /login') {
        let raw = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) return send(413, { ok: false });
        }
        const body = JSON.parse(raw);
        if (body?.username === 'demo' && body?.password === 'demo') return send(200, { ok: true, data: { token } });
        return send(401, { ok: false });
      }
      if (route === 'GET /profile') {
        if (req.headers.authorization !== 'Bearer ' + token) return send(401, { ok: false });
        return send(200, { data: { username: 'demo' } });
      }
      if (testRoutes) {
        if (route === 'GET /redirect') return send(302, {}, { Location: '/health' });
        if (route === 'GET /slow') {
          res.writeHead(200);
          res.write('{');
          const timer = setTimeout(() => res.end('}'), 1500);
          res.on('close', () => clearTimeout(timer));
          return;
        }
        if (route === 'GET /large') return send(200, { data: 'x'.repeat(1100000) });
        if (route === 'GET /text') return res.end('ready secret-text');
        if (route === 'GET /echo') return send(200, {
          nested: [{ ok: true }], url: req.url, secretEcho: req.headers['x-value'],
          access_token: 'never-print-token', password: 'never-print-password', sessionId: 'never-print-session'
        });
      }
      send(404, { ok: false });
    } catch {
      if (!res.headersSent) send(400, { ok: false });
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })
  };
}
