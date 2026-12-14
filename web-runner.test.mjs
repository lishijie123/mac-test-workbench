import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, symlink, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runWebCases, createWebRunner } from './web-runner.mjs';
import { startWebFixture } from './web-fixture.mjs';
import { parseWebMarkdown } from './web-parser.mjs';

const sample = await readFile(new URL('./web-sample.md', import.meta.url), 'utf8');
const cases = parseWebMarkdown(sample).cases;
const baseUrl = 'http://127.0.0.1:60000';
const args = { baseUrl, cases, allowAction: true, timeoutMs: 35 };
const readOnly = [{ id: 'read', name: '检查网址', steps: [{ action: 'goto', path: '/' }, { action: 'assertUrl', path: '/' }] }];
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'md-web-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// This driver records orchestration calls only. It neither launches a browser
// nor writes imitation screenshot or video files.
function stub(opts = {}) {
  const calls = [];
  const run = createWebRunner(async () => {
    calls.push('launch');
    return {
      close: async () => { calls.push('close'); },
      newContext: async options => {
        calls.push(options);
        const context = new EventEmitter();
        const page = new EventEmitter();
        let url, result, route, ws;
        Object.assign(context, {
          newPage: async () => page,
          route: async (_, handler) => { route = handler; },
          routeWebSocket: async (_, handler) => { ws = handler; },
          close: async () => { calls.push('close context'); }
        });
        Object.assign(page, {
          goto: async value => {
            url = value;
            calls.push('goto');
            await opts.onGoto?.({ page, route, ws, context });
            return { ok: () => true };
          },
          url: () => url,
          waitForURL: async predicate => { assert.ok(predicate(new URL(url))); },
          getByLabel: (name, o) => ({
            fill: async val => { calls.push(['fill', name, o.exact]); result = val; }
          }),
          getByRole: (role, o) => ({ click: async () => { calls.push(['click', role, o.name, o.exact]); } }),
          getByTestId: () => ({ innerText: async () => opts.actual ?? result }),
          locator: () => ({}),
          screenshot: async () => { calls.push('screenshot'); throw new Error('private screen'); }
        });
        return context;
      }
    };
  });
  return { run, calls };
}

test('真实本机 HTTP 演示页可达、无写入接口', async t => {
  const fixture = await startWebFixture();
  t.after(fixture.close);
  const res = await fetch(fixture.baseUrl);
  assert.equal(res.status, 200);
  const html = await res.text();
  for (const part of ['测试任务', '新增', 'data-testid="result"', 'textContent']) assert.ok(html.includes(part));
  assert.equal((await fetch(fixture.baseUrl, { method: 'POST' })).status, 404);
  assert.equal((await fetch(fixture.baseUrl + '/other')).status, 404);
});

test('未授权操作、非法步骤、缺变量、目录和取消均在启动前拦截', async t => {
  const { run, calls } = stub();
  const dir = await temporary(t);
  await symlink(dir, join(dir, 'link'));
  for (const input of [
    { allowAction: false }, { allowAction: 'true' }, { timeoutMs: 0 }, { recordVideo: true },
    { captureEvidence: true, artifactDir: join(dir,'link') },
    { baseUrl: 'http://a:b@localhost/' }, { baseUrl: 'file:///tmp' },
    { signal: AbortSignal.abort() },
    { cases: parseWebMarkdown(sample.replace('示例任务','{{missing}}')).cases },
    ...['//example.invalid/','/\\other','javascript:alert(1)','https://example.invalid/'].map(path => ({
      cases: [{ steps: [{ action: 'goto', path }, ...cases[0].steps.slice(1)] }]
    })),
    { cases: [{ steps: [...cases[0].steps, { action:'evaluate' }] }] },
    { cases: [{ steps: Array(31).fill({ action:'goto',path:'/' }) }] }
  ]) {
    const { summary } = await run({ ...args, ...input });
    assert.equal(summary.blocked, 1);
  }
  await assert.rejects(run({ ...args, cases: Array(21).fill(cases[0]) }), /20/);
  const withMissing = parseWebMarkdown(sample.replace('示例任务','{{required}}')).cases;
  const batch = await run({ ...args, cases: [...cases,...withMissing] });
  assert.equal(batch.summary.blocked,2);
  assert.deepEqual(calls, []);
});

test('注入替身：顺序、精确定位、独立会话、默认不采证和失败文本脱敏', async () => {
  const secret = 'private-marker';
  const more = parseWebMarkdown(sample.replace('示例任务','{{secret}}').replace('新增测试任务', secret)).cases;
  const { run, calls } = stub();
  const events = [];
  const output = await run({ ...args, cases: [...cases,...more,...readOnly], variables: { secret } }, r => events.push(r));
  assert.deepEqual(output.summary, { total: 3, passed: 2, failed: 1, blocked: 0, error: 0 });
  assert.deepEqual(events, output.results);
  assert.equal(output.results[1].checks.at(-1).passed, false);
  assert.equal(JSON.stringify(output).includes(secret), false);
  assert.equal(calls.includes('screenshot'), false);
  assert.equal(calls.filter(c => c === 'close context').length, 3);
  assert.equal(calls.at(-1), 'close');
  assert.equal(calls[1].serviceWorkers,'block');
  assert.equal(calls[1].acceptDownloads,false);
  assert.equal(calls[1].recordVideo, undefined);
  assert.deepEqual(calls.slice(2,5), ['goto',['fill','测试任务',true],['click','button','新增',true]]);
});

test('注入替身：禁跨域、重定向、未授权 POST、新窗口、WebSocket 及下载', async () => {
  for (const kind of ['outside','redirect','post','popup','websocket','attachment']) {
    let fetched = false, fulfilled = false;
    const { run } = stub({ onGoto: async ({ page, route, ws, context }) => {
      if (kind === 'popup') return context.emit('page',{ close: async () => {} });
      if (kind === 'websocket') return ws({ close: async () => {} });
      await route({
        request: () => ({
          url: () => kind === 'outside' ? 'http://127.0.0.1:60001' : baseUrl,
          method: () => kind === 'post' ? 'POST' : 'GET',
          isNavigationRequest: () => true, frame: () => ({ page: () => page })
        }),
        fetch: async options => {
          fetched = true;
          assert.equal(options.maxRedirects,0);
          return {
            status: () => kind === 'redirect' ? 302 : 200,
            headers: () => ({ 'content-disposition': 'attachment' }),
            dispose: async () => {}
          };
        },
        abort: async () => {}, fulfill: async () => { fulfilled = true; }
      });
    }});
    const output = await run({ ...args, cases: readOnly, allowAction: false });
    assert.equal(output.summary.blocked, 1, kind);
    assert.equal(fetched, ['redirect','attachment'].includes(kind));
    assert.equal(fulfilled, false);
  }
});

test('注入替身：停止后不执行剩余操作，不会将采证异常冒充截图', async t => {
  const controller = new AbortController();
  const { run, calls } = stub({ onGoto: () => controller.abort() });
  const { summary } = await run({ ...args, cases: [...cases, ...readOnly], signal: controller.signal });
  assert.equal(summary.blocked, 2);
  assert.equal(calls.filter(x=>x === 'goto').length,1);
  assert.equal(calls.some(x=>Array.isArray(x)),false);
  const dir = await temporary(t);
  const capture = stub();
  const output = await capture.run({ ...args, captureEvidence: true, artifactDir: dir });
  assert.equal(output.summary.error, 1);
  assert.equal(output.results[0].artifacts, undefined);
  assert.deepEqual(await readdir(dir), []);
});

test('真实 Chromium：本机演示填写与断言，成功和失败分别截图录屏（缺运行组件明确跳过）', async t => {
  const fixture = await startWebFixture();
  t.after(fixture.close);
  const artifactDir = await temporary(t);
  const mismatch = parseWebMarkdown(sample.replace('= 示例任务\n', '= 改用另一值\n')).cases;
  const result = await runWebCases({ baseUrl: fixture.baseUrl, cases: [...cases,...mismatch], allowAction:true,
    captureEvidence:true, recordVideo:true, artifactDir });
  if (result.results[0].status === 'blocked' && result.results[0].message.includes('install:browser')) {
    assert.equal(result.summary.blocked, 2);
    assert.deepEqual(await readdir(artifactDir), []);
    return t.skip(result.results[0].message);
  }
  assert.deepEqual(result.results.map(row=>row.status), ['passed','failed']);
  for (const row of result.results) {
    assert.match(row.artifacts.screenshot, /^[a-f0-9-]{36}\.png$/);
    const image = await readFile(join(artifactDir,row.artifacts.screenshot));
    assert.equal(image.subarray(0,8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(image.length > 256);
    assert.match(row.artifacts.video, /^[a-f0-9-]{36}\.webm$/);
    const video = await readFile(join(artifactDir, row.artifacts.video));
    assert.equal(video.readUInt32BE(0), 0x1a45dfa3);
    assert.ok(video.length > 256);
  }
});

test('真实 Chromium：按主文档判定点击导航，忽略普通资源、XHR 和子框架 HTTP 错误', async t => {
  const artifactDir = await temporary(t);
  const requests = [];
  const site = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/') return res.end(
      '<form action="/done" method="POST"><button>Save</button><button formaction="/ok">Add</button></form>' +
      '<a href="/missing">Missing</a><a href="/redirect">Redirect</a>');
    if (req.url === '/done') return res.writeHead(500).end('Save error');
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/unreachable' }).end();
    if (req.url === '/ok') return res.writeHead(201).end(
      '<img src="/image"><iframe src="/frame"></iframe><output></output>' +
      '<script>window.onload = () => { const xhr = new XMLHttpRequest(); xhr.open("GET", "/xhr");' +
      'xhr.onload = () => document.querySelector("output").textContent = "Ready"; xhr.send(); };</script>');
    res.writeHead(404).end('Missing');
  });
  await new Promise((resolve, reject) => { site.once('error', reject); site.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { site.close(resolve); site.closeAllConnections(); }));
  const plan = parseWebMarkdown([
    '## 保存\n1. 打开 /\n2. 点击 role:button:Save\n3. 断言网址 /done',
    '## 直接打开\n1. 打开 /done\n2. 断言网址 /done',
    '## 链接\n1. 打开 /\n2. 点击 role:link:Missing\n3. 断言可见 text:Missing',
    '## 成功\n1. 打开 /\n2. 点击 role:button:Add\n3. 断言可见 text:Ready',
    '## 重定向\n1. 打开 /\n2. 点击 role:link:Redirect\n3. 断言网址 /unreachable',
    '## 超时\n1. 打开 /\n2. 断言可见 text:Never'
  ].join('\n'));
  assert.deepEqual(plan.issues, []);
  const result = await runWebCases({ baseUrl: 'http://127.0.0.1:' + site.address().port, cases: plan.cases,
    timeoutMs: 1500, allowAction: true, captureEvidence: true, artifactDir });
  if (result.results[0].status === 'blocked' && result.results[0].message.includes('install:browser'))
    return t.skip(result.results[0].message);
  const [post, direct, link, ok, redirect, timeout] = result.results;
  assert.deepEqual(result.results.map(r => r.status), ['failed','failed','failed','passed','blocked','failed']);
  for (const row of [post, direct, link]) {
    assert.match(row.message, row === link ? /HTTP 404/ : /HTTP 500/);
    assert.equal(row.checks.at(-1).passed, false);
    const png = await readFile(join(artifactDir, row.artifacts.screenshot));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  assert.equal(ok.checks.length, 3);
  assert.match(redirect.message, /重定向/);
  assert.equal(redirect.artifacts, undefined);
  assert.match(timeout.message, /超时/);
  assert.equal(requests.filter(x => x === 'POST /done').length, 1);
  assert.ok(!requests.includes('GET /unreachable'));
  for (const path of ['/xhr','/frame','/image']) assert.ok(requests.includes('GET ' + path));
});
