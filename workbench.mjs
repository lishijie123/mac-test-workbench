// 一个入口，两个独立控制台。仅链接到随机分配的本机端口，不转发任何请求。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { access, constants } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
class ConfigError extends Error {}
function originOf(s) {
  if (typeof s === 'string' && /^https?:\/\/[^\s\\/?#@%]+\/?$/i.test(s)) {
    try { return new URL(s).origin; } catch { /* 不在错误信息里回显输入 */ }
  }
  throw new ConfigError('--target 只能指定已授权的 http(s)://主机[:端口]，不能含账号、路径或查询。');
}

async function checkBrowserFiles() {
  try {
    const { chromium } = require('playwright');
    await access(chromium.executablePath(), constants.X_OK);
    return '已找到 Chromium 文件，运行时检查能否启动。';
  } catch {
    return '未检测到完整浏览器依赖。可先预览，执行前请按说明安装。';
  }
}

function home({api, web, browserNote, targetCount}, nonce) {
  function card(app, title, desc, note, icon) {
    const control = app
      ? `<a href="${app.url}/" target="_blank" rel="noopener noreferrer">打开${title}<span aria-hidden="true">↗</span></a>`
      : '<strong>请检查模块文件后重新启动</strong>';
    return `<article>
      <header><svg aria-hidden="true" viewBox="0 0 24 24">${icon}</svg>
      ${app ? '<span>控制台已启动</span>' : '<strong>启动失败</strong>'}</header>
      <h2>${title}</h2><p>${desc}</p><small>${app ? note : '另一个模块不受影响。'}</small>
      ${control}
    </article>`;
  }
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>本机自动化测试台</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#f3f6f8;color:#17243b;font:16px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
main{max-width:960px;margin:auto;padding:clamp(28px,8vh,100px) 24px}
h1{font-size:clamp(28px,5vw,40px);letter-spacing:-.04em;margin:14px 0 4px}p,small{margin:0;color:#52647a}
aside{font-size:13px;font-weight:650;color:#095d54}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:20px;margin:32px 0 24px}
article{display:flex;flex-direction:column;align-items:flex-start;background:white;border:1px solid #dce4e9;border-radius:18px;padding:28px}
header{display:flex;align-items:center;justify-content:space-between;width:100%;font-size:13px;color:#095d54}
header span{background:#e3f4ee;padding:4px 12px;border-radius:20px}
svg{stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.6;fill:none;width:30px}
h2{font-size:23px;margin:18px 0 5px}small{display:block;margin:12px 0 24px;font-size:14px}
a{display:inline-flex;gap:16px;align-items:center;justify-content:center;background:#095d54;color:white;
border-radius:10px;font-weight:600;text-decoration:none;margin-top:auto;padding:10px 20px}
a:hover{background:#074942}a:focus-visible{outline:3px solid #275ea1;outline-offset:3px}
strong{color:#ac352a}footer{color:#52647a;font-size:14px;border-top:1px solid #dce4e9;padding-top:16px}
</style></head><body>
<main><aside>本机自动化测试台　/　v0.3.1</aside>
<h1>这次要测什么？</h1>
<p>选一个模块，导入 Markdown，预览后再运行。第一次用，可以先跑内置示例。</p>
<section>
${card(api,'接口测试','导入单份或多份 GET 规格表，核对建议后再测试。也支持标准用例。',
  '可下载精简报告和结果证据图，证据图不是截图。','<path d="m8 6-6 6 6 6m8-12 6 6-6 6M14 3l-4 18"/>')}
${card(web,'网页测试','在 Chromium 中打开网页，填写、点击，并检查文字、元素或网址。可选截图和录屏。',
  browserNote,'<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 9h20M6 6.5h.2m3 0h.2"/>')}
</section>
<footer>${targetCount ? '启动参数另指定了 ' + targetCount + ' 个测试环境。' : '默认提供本机演示环境。'}
规格表可在接口模块单独设置项目。入口在新标签页打开。原生 App 测试尚未开放。</footer>
</main></body></html>`;
}

export async function startWorkbench({port = 4321, targets = []} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('端口无效。');
  const allowed = [...new Set(targets.map(originOf))];
  let state;
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    const nonce = randomBytes(18).toString('hex');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'nonce-" + nonce + "'");
    const fail = status => { res.writeHead(status); res.end(); };
    if (!state) return fail(503);
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== state.host ||
        (req.headers.origin !== undefined && req.headers.origin !== state.url) ||
        ![undefined, 'none', 'same-origin'].includes(req.headers['sec-fetch-site'])) return fail(403);
    if (req.method !== 'GET' || req.url !== '/') return fail(404);
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    res.end(home(state, nonce));
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = new URL('http://127.0.0.1:' + server.address().port);
  const options = {port:0, targets:allowed};
  const [api, web, browserNote] = await Promise.all([
    import('./server.mjs').then(m => m.startServer(options)).catch(() => null),
    import('./web-server.mjs').then(m => m.startWebServer(options)).catch(() => null),
    checkBrowserFiles(),
  ]);
  let stopping;
  const close = () => stopping ??= (async () => {
    state = undefined;
    const results = await Promise.allSettled([
      new Promise(resolve => {server.close(resolve);server.closeAllConnections();}),
      api?.close(), web?.close()
    ]);
    if (results.some(r => r.status === 'rejected')) throw new Error('服务清理未完成。');
  })();
  if (!api && !web) {
    await close();
    throw new ConfigError('两个模块都未能启动，请检查项目文件。');
  }
  state = {url:url.origin, host:url.host, api, web, browserNote, targetCount:allowed.length};
  return {url:url.origin, apiUrl:api?.url, webUrl:web?.url, close};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options:{target:{type:'string',multiple:true},port:{type:'string'}}});
    const app = await startWorkbench({port:Number(values.port ?? 4321), targets:values.target});
    const shutdown = () => {
      // 即使某个子服务仍有长连接，也不让命令行无限等待。
      const guard = setTimeout(() => {
        console.error('服务未及时关闭，已强制退出。请检查未完成的测试及临时文件。');
        process.exit(1);
      }, 6000);
      guard.unref();
      app.close().then(() => clearTimeout(guard)).catch(() => {
        console.error('临时文件清理失败。');process.exitCode=1;
      });
    };
    process.once('SIGINT',shutdown);
    process.once('SIGTERM',shutdown);
    console.log('本机自动化测试台：' + app.url + '   按 Ctrl+C 停止全部模块。');
    if (!app.apiUrl || !app.webUrl) console.warn((app.apiUrl ? '网页' : '接口') + '测试模块未启动，请检查文件。另一个模块可用。');
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : e.code === 'EADDRINUSE' ?
      '端口已占用，请添加 --port 4323。' : '启动失败，请检查参数和项目文件。');
    process.exitCode = 1;
  }
}

