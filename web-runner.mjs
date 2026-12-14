// Isolated, temporary Chromium sessions for explicitly authorized test sites only.
// Document steps are data. Neither browser commands nor executable code come from Markdown.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { chmod, copyFile, constants, lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { validateStep } from './web-parser.mjs';

const require = createRequire(import.meta.url);
const labels = {
  goto: '打开页面', fill: '填写', click: '点击',
  assertVisible: '检查可见', assertText: '检查文本', assertUrl: '检查网址'
};
const installHint = '请在工具目录运行 npm install，再运行 npm run install:browser。';
const cancelled = '本次测试已停止。';
class Blocked extends Error {}
class Failure extends Error {}
function guard(ok, message) { if (!ok) throw new Blocked(message); }
function checkAbort(signal) { guard(!signal?.aborted, cancelled); }

export function validateWebBaseUrl(value) {
  const message = '测试地址只能包含 HTTP(S) 协议、主机和可选端口。';
  guard(typeof value === 'string' && /^https?:\/\/[^\s/?#@\\]+\/?$/i.test(value), message);
  let url;
  try { url = new URL(value); } catch { throw new Blocked(message); }
  guard(url.pathname === '/' && !url.username && !url.password, message);
  return url.origin;
}
function sameSite(url, origin) {
  try {
    const dest = new URL(url);
    return /^https?:$/.test(dest.protocol) && dest.origin === origin && !dest.username && !dest.password;
  } catch { return false; }
}

function plan(item, variables, allowAction) {
  const steps = item?.steps;
  guard(Array.isArray(steps) && steps.length >= 2 && steps.length <= 30, '每条用例要求 2 至 30 步。');
  guard(steps[0]?.action === 'goto' && ['assertUrl','assertText','assertVisible'].includes(steps.at(-1)?.action),
    '必须先打开站内页面，最后执行一条断言。');
  return Array.from(steps, raw => {
    let step;
    try { step = validateStep(raw); } catch { throw new Blocked('步骤格式、定位方式或站内路径无效。'); }
    if (step.action === 'fill' || step.action === 'click') guard(allowAction === true, '请先确认允许在测试环境中填写和点击。');
    if (step.action === 'fill') {
      step.value = step.value.replace(/\{\{([A-Za-z_]\w*)\}\}/g, (_, key) => {
        guard(Object.hasOwn(variables, key) && variables[key] !== '', '填写步骤缺少变量，请补全测试数据。');
        return String(variables[key]);
      });
      guard(step.value.length <= 8192, '填写内容过长。');
    }
    return step;
  });
}

async function launchChromium() {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { throw new Blocked('没有可用的 Playwright。' + installHint); }
  try { return await chromium.launch({ headless: true, timeout: 12000 }); }
  catch (error) {
    if (/executable doesn't exist|executable not found|ENOENT/i.test(error.message))
      throw new Blocked('找不到 Playwright Chromium。' + installHint);
    throw new Blocked('无法启动 Chromium，请检查本机浏览器组件与运行权限。');
  }
}

async function evidenceRoot(dir) {
  guard(typeof dir === 'string' && isAbsolute(dir), '请指定本机证据目录。');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  guard(stat.isDirectory() && !stat.isSymbolicLink(), '证据目录必须是实际文件夹。');
  return realpath(dir);
}
async function saveVideo(video, dir, tempDir) {
  const src = await video.path();
  guard((await lstat(src)).isFile() && (await realpath(src)).startsWith(tempDir + '/'), '录屏文件位置异常。');
  const file = await open(src, 'r');
  try {
    const magic = Buffer.alloc(256);
    await file.read(magic, 0, magic.length, 0);
    guard(magic.readUInt32BE(0) === 0x1a45dfa3 && magic.includes(Buffer.from('4282847765626d','hex')),
      '录屏未生成有效文件。');
  } finally { await file.close(); }
  const name = randomUUID() + '.webm';
  await copyFile(src, join(dir, name), constants.COPYFILE_EXCL);
  await chmod(join(dir, name), 0o600);
  return name;
}
async function saveScreenshot(page, dir, timeout) {
  const png = await page.screenshot({
    type: 'png', timeout, mask: [page.locator('input, textarea, [contenteditable], [autocomplete]')]
  });
  guard(Buffer.isBuffer(png) && png.length > 32 && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && png.toString('ascii', 12, 16) === 'IHDR', '截图未生成有效文件。');
  const name = randomUUID() + '.png';
  await writeFile(join(dir, name), png, { flag: 'wx', mode: 0o600 });
  return name;
}

function locate(page, { kind, value, role }) {
  if (kind === 'label') return page.getByLabel(value, { exact: true });
  if (kind === 'testId') return page.getByTestId(value);
  if (kind === 'text') return page.getByText(value, { exact: true });
  return page.getByRole(role, { name: value, exact: true });
}
async function runStep(page, step, { origin, timeoutMs: timeout, signal }) {
  const { action, value, path } = step;
  if (action === 'goto' || action === 'assertUrl') {
    const url = new URL(path, origin).href;
    guard(sameSite(url, origin), '禁止跨站跳转。');
    if (action === 'assertUrl') {
      // Predicate avoids interpreting '?' or '*' in a URL as a glob.
      return page.waitForURL(actual => actual.href === url, { timeout, waitUntil: 'domcontentloaded' });
    }
    const response = await page.goto(url, { timeout, waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Failure('测试页面未返回成功状态。');
    return;
  }
  const target = locate(page, step.locator);
  if (action === 'fill') return target.fill(value, { timeout });
  if (action === 'click') return target.click({ timeout });
  if (action === 'assertVisible') return target.waitFor({ state: 'visible', timeout });
  const deadline = performance.now() + timeout;
  do {
    checkAbort(signal);
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
    if ((await target.innerText({ timeout: remaining })).trim() === value.trim()) return;
    await delay(Math.max(0, Math.min(75, deadline - performance.now())), undefined, { signal });
  } while (performance.now() < deadline);
  throw new Failure('文本与预期不一致。');
}

async function intercept(context, page, { origin, allowAction, timeoutMs }, block, networkError) {
  // route.continue() can follow redirects without a second intercept. Fetch exactly
  // one response ourselves and never hand a redirect back to the browser.
  await context.route('**/*', async route => {
    const request = route.request();
    const deny = async message => { block(message); await route.abort().catch(() => {}); };
    let response;
    try {
      if (!sameSite(request.url(), origin)) return deny('已阻止访问其他站点或协议。');
      if (request.isNavigationRequest() && request.frame().page() !== page) return deny('已阻止新窗口。');
      if (!allowAction && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return deny('已阻止未经确认的写入请求。');
      response = await route.fetch({ maxRedirects: 0, timeout: timeoutMs });
      const status = response.status();
      if (status >= 300 && status < 400 && status !== 304) return deny('已阻止重定向，请直接填写最终站内路径。');
      const headers = response.headers();
      if (/attachment/i.test(headers['content-disposition'] || '')) return deny('已阻止文件下载。');
      await route.fulfill({ response });
    } catch {
      networkError();
      await route.abort().catch(() => {});
    } finally { await response?.dispose().catch(() => {}); }
  });
  await context.routeWebSocket('**/*', async socket => {
    block('测试模式不允许 WebSocket 连接。');
    await socket.close().catch(() => {});
  });
  context.on('page', popup => {
    if (popup !== page) { block('已阻止新窗口。'); void popup.close().catch(() => {}); }
  });
  page.on('download', d => { block('已阻止文件下载。'); void d.cancel().catch(() => {}); });
  page.on('framenavigated', frame => {
    if (!sameSite(frame.url(), origin) && frame.url() !== 'about:blank') block('已阻止站外或非 HTTP(S) 导航。');
  });
}

async function execute(browser, steps, opts) {
  const { origin, timeoutMs, signal, dir, recordVideo } = opts;
  const checks = [], artifacts = {};
  let context, page, temp, video, reason, documentFailure, ioError = false, evidenceError = false;
  let status = 'passed', message = '所有步骤均通过。';
  const stop = () => { void context?.close().catch(() => {}); };
  const block = msg => { reason ||= msg; };
  const verify = () => {
    checkAbort(signal);
    guard(!reason, reason);
    if (ioError) throw new Error();
    if (documentFailure) throw documentFailure;
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (recordVideo) temp = await mkdtemp(join(dir, '.record-'));
    checkAbort(signal);
    const viewport = { width: 1280, height: 800 };
    context = await browser.newContext({
      acceptDownloads: false, serviceWorkers: 'block', viewport,
      ...(temp && { recordVideo: { dir: temp, size: viewport } })
    });
    checkAbort(signal);
    page = await context.newPage();
    if (temp) video = page.video();
    // 点击、表单提交和脚本也会触发导航，不能仅凭 URL 或错误页上的文字判通过。
    // 只检查当前页主框架的文档，保留第一个失败，并让浏览器正常显示错误页以便取证。
    page.on('response', response => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame() && !response.ok())
        documentFailure ||= new Failure('测试页面未返回成功状态（HTTP ' + response.status() + '）。');
    });
    await intercept(context, page, opts, block, () => { ioError = true; });
    for (const step of steps) {
      verify();
      const check = { label: '第 ' + (checks.length + 1) + ' 步 · ' + labels[step.action], passed: false };
      checks.push(check);
      await runStep(page, step, opts);
      verify();
      guard(sameSite(page.url(), origin), '已阻止非站内导航。');
      check.passed = true;
    }
  } catch (error) {
    const blocked = error instanceof Blocked || reason || signal?.aborted;
    if (!blocked && documentFailure) error = documentFailure;
    const failed = !ioError && (error instanceof Failure || error?.name === 'TimeoutError');
    status = blocked ? 'blocked' : failed ? 'failed' : 'error';
    message = blocked ? (signal?.aborted ? cancelled : reason || error.message)
      : failed ? (error instanceof Failure ? error.message : '等待超时，请检查定位信息、页面和预期。')
      : !page && recordVideo ? '录屏环境不可用。' + installHint : '浏览器执行异常，请检查测试站点和定位信息。';
  } finally {
    if (dir && page && status !== 'blocked' && sameSite(page.url(), origin)) {
      try { artifacts.screenshot = await saveScreenshot(page, dir, timeoutMs); }
      catch { evidenceError = true; }
    }
    signal?.removeEventListener('abort', stop);
    if (context) await context.close().catch(() => { ioError = true; });
    if (temp) {
      try {
        if (status !== 'blocked' && !reason && !signal?.aborted) artifacts.video = await saveVideo(video, dir, temp);
      } catch { evidenceError = true; }
      finally { await rm(temp, { recursive: true, force: true }); }
    }
  }
  if (reason || signal?.aborted) {
    for (const filename of Object.values(artifacts)) await rm(join(dir, filename), { force: true });
    return { checks, status: 'blocked', message: signal?.aborted ? cancelled : reason };
  }
  if (status === 'passed' && ioError) { status = 'error'; message = '页面请求或会话关闭异常。'; }
  // 最后一次断言与截图、会话关闭之间也可能收到异步导航响应。
  if (status === 'passed' && documentFailure) {
    status = 'failed';
    message = documentFailure.message;
    checks.at(-1).passed = false;
  }
  if (evidenceError) {
    if (status === 'passed') status = 'error';
    message += ' 部分证据未能保存，请检查磁盘和浏览器组件。';
  }
  return { checks, status, message, ...(Object.keys(artifacts).length && { artifacts }) };
}

// Unit tests inject a driver directly; the HTTP endpoint never accepts browser options.
export function createWebRunner(launch) {
  return async function run({ cases, baseUrl, variables = {}, allowAction = false, timeoutMs = 5000,
    signal, captureEvidence = false, recordVideo = false, artifactDir }, onEvent = () => {}) {
    guard(Array.isArray(cases) && cases.length > 0 && cases.length <= 20, '每批需要 1 到 20 条用例。');
    let invalid, origin, dir, browser, startupError;
    const secrets = new Set(), plans = [];
    try {
      origin = validateWebBaseUrl(baseUrl);
      guard(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30000, '每步超时需为 1 到 30000 毫秒。');
      guard([allowAction, captureEvidence, recordVideo].every(flag => typeof flag === 'boolean'), '测试授权选项无效。');
      guard(!recordVideo || captureEvidence, '启用录屏前，请先同意保存本机证据。');
      guard(variables && typeof variables === 'object' && !Array.isArray(variables)
        && Object.keys(variables).length <= 100, '请提供不超过 100 项的测试变量。');
      for (const [key, val] of Object.entries(variables)) {
        guard(/^[A-Za-z_]\w{0,63}$/.test(key) && !['__proto__','prototype','constructor'].includes(key)
          && (typeof val === 'string' || typeof val === 'boolean' || Number.isFinite(val)) && String(val).length <= 8192,
        '测试变量名称或值无效。');
        if (val !== '') secrets.add(String(val));
      }
      // Resolve every selected variable before the first interaction. Otherwise
      // a later missing value could make rerunning the batch duplicate a write.
      for (const item of cases) {
        checkAbort(signal);
        const steps = plan(item, variables, allowAction);
        for (const step of steps) if (step.action === 'fill') secrets.add(step.value);
        plans.push(steps);
      }
      if (captureEvidence) dir = await evidenceRoot(artifactDir);
    } catch (error) { invalid = error instanceof Blocked ? error.message : '无法准备本地证据目录。'; }
    const summary = { total: cases.length, passed: 0, failed: 0, blocked: 0, error: 0 };
    const results = [];
    const redact = value => {
      let name = value.slice(0, 256);
      for (const secret of secrets) name = name.replaceAll(secret, '•');
      return name.replace(/(?:bearer\s+|(?:token|password|secret|密码|密钥)\s*[:=：]\s*)\S+/ig, '•••');
    };
    try {
      for (const item of cases) {
        const start = performance.now();
        let outcome;
        try {
          checkAbort(signal);
          guard(!invalid, invalid);
          const steps = plans[results.length];
          if (!browser && !startupError) {
            try { browser = await launch(); }
            catch (error) { startupError = error instanceof Blocked ? error.message : '无法启动测试浏览器。' + installHint; }
          }
          guard(!startupError, startupError);
          outcome = await execute(browser, steps, { origin, allowAction, timeoutMs, signal, dir, recordVideo });
        } catch (error) {
          outcome = error instanceof Blocked
            ? { status: 'blocked', message: error.message, checks: [] }
            : { status: 'error', message: '测试执行异常，请检查本机测试环境。', checks: [] };
        }
        const result = {
          id: !invalid && typeof item?.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(item.id)
            ? redact(item.id) : 'web-' + (results.length + 1),
          name: !invalid && typeof item?.name === 'string' ? redact(item.name) : 'Web 用例 ' + (results.length + 1),
          method: 'WEB', path: '—', durationMs: Math.round(performance.now() - start), ...outcome
        };
        results.push(result);
        summary[result.status]++;
        await onEvent(result);
      }
    } finally { if (browser) await browser.close().catch(() => {}); }
    return { results, summary };
  };
}
export const runWebCases = createWebRunner(launchChromium);
