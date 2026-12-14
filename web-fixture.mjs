// Ephemeral loopback page. It has no storage, outbound resources or backend writes.
import { createServer } from 'node:http';

const html = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>测试任务 · 本机演示</title>
<style>
  body{font:18px system-ui;background:#f2f6f8;color:#14374a;margin:12vh auto;max-width:520px}
  main{background:white;border:1px solid #dae5ed;border-radius:18px;padding:32px}
  label,output{display:block;margin:16px 0}input,button{padding:12px;font:inherit;border:1px solid #adc1cb;border-radius:8px}
  button{background:#016865;color:white}output{color:#016865;overflow-wrap:anywhere}
</style>
<main>
  <small>本机演示 · 刷新后清空</small><h1>任务清单</h1>
  <form><label for="task">测试任务</label>
    <input id="task" autocomplete="off" required><button type="submit">新增</button>
  </form>
  <output data-testid="result" aria-live="polite">还没有任务</output>
</main>
<script>
  document.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    document.querySelector('output').textContent = document.querySelector('input').value;
  });
</script></html>`;

export async function startWebFixture() {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"
    });
    res.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })
  };
}
