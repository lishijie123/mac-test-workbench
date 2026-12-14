// 本地工具只提供明确允许的测试环境，不根据导入的文档选择目的主机。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseMarkdown, parseSafeJson } from './parser.mjs';
import { runCases } from './runner.mjs';
import { startFixture } from './fixture.mjs';

const MAX_DOC = 512 * 1024;
const MAX_CASES = 50;
const isObject = x => x && typeof x === 'object' && !Array.isArray(x);
class InputError extends Error {}
function requireInput(test, message) {
  if (!test) throw new InputError(message);
}
function normalizeTarget(s) {
  const message = '--target 需要 http(s)://主机[:端口]，不能含凭据、路径、查询参数或锚点。';
  requireInput(/^https?:\/\/[^\s\\/?#@]+\/?$/i.test(s), message);
  try { return new URL(s).origin; } catch { throw new InputError(message); }
}
async function readInput(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireInput(size <= 3 * 1024 * 1024, '请求过大。');
    chunks.push(chunk);
  }
  let data;
  try { data = parseSafeJson(Buffer.concat(chunks).toString()); }
  catch (err) { throw new InputError('请求参数：' + err.message); }
  requireInput(isObject(data) && typeof data.markdown === 'string' && data.markdown.trim(), '请先导入 Markdown。');
  requireInput(Buffer.byteLength(data.markdown) <= MAX_DOC, '单份文档不能超过 512 KB。');
  return data;
}

// Evidence is an allow-list projection, never a redaction of the raw document.
export function renderEvidence(result, number, completedAt, demo = false) {
  const palette = new Map([
    ['passed', ['通过', '#006c57']], ['failed', ['断言失败', '#b02b28']],
    ['error', ['请求错误', '#a32c47']], ['blocked', ['已拦截', '#8c510c']]
  ]);
  const [status, accent] = palette.get(result.status) ?? ['未知', '#4c5971'];
  const method = ['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(result.method) ? result.method : '—';
  const http = code => Number.isInteger(code) && code >= 100 && code < 600 ? String(code) : '—';
  const integer = n => Number.isSafeInteger(n) && n >= 0 ? String(n) : '—';
  const checks = result.checks ?? [];
  const shown = checks.map((c,i) => ({c, n:i+1})).sort((a,b) => Number(a.c.passed)-Number(b.c.passed)).slice(0,12);
  const statusOnly = result.assertionScope === 'http-status-only';
  const scope = result.fieldSummary;
  const height = 484 + 56 * Math.max(shown.length,1) + (scope ? 72 : statusOnly ? 36 : 0);
  const timestamp = new Date(completedAt).toISOString().replace('T',' ').replace('Z',' UTC');
  const ink = '#17243b', muted = '#596b7c';
  const text = (x,y,label,size=24,color=ink,weight=400) =>
    '<text x="'+x+'" y="'+y+'" font-size="'+size+'" fill="'+color+'" font-weight="'+weight+'">'+label+'</text>';
  const card = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="'+height+'" viewBox="0 0 1080 '+height+'">',
    '<rect width="100%" height="100%" fill="#f2f6f8"/>',
    '<rect x="24" y="24" width="1032" height="'+(height-48)+'" rx="24" fill="#ffffff"/>',
    '<g font-family="PingFang SC, Microsoft YaHei, Noto Sans CJK SC, sans-serif">',
    text(68,85,'接口试验台   /   结果证据图',24,muted,600),
    text(822,85,demo?'本机演示服务':'指定测试环境',24,muted),
    text(68,168,'用例 #'+integer(number)+'   ·   '+method,46,ink,700),
    text(800,168,status,42,accent,700),
    text(68,226,'完成时间   '+timestamp,24,muted),
    text(68,291,'HTTP 状态码   '+http(result.httpStatus),30,ink,600),
    text(561,291,'耗时   '+integer(result.durationMs)+' ms',30,ink,600),
    '<path d="M68 326H1012" stroke="#dce4e9" stroke-width="2"/>',
    text(68,375,'断言通过   '+checks.filter(c=>c.passed).length+' / '+checks.length,26,ink,600),
    text(581,375,checks.length>12?'仅展示前 12 项，失败优先':'已隐藏字段名和业务值',22,muted)
  ];
  if (!shown.length) card.push(text(68,431,'没有可用的断言结果',24,muted));
  shown.forEach(({c,n},i) => {
    const y=431 + 56*i;
    const kind = c.label==='HTTP 状态码' ? 'HTTP 状态码     预期 '+http(c.expected)+'，实际 '+http(c.actual)
      : c.label==='响应 JSON 有效性' ? '响应 JSON 有效性'
      : c.label?.startsWith('JSON · ') ? 'JSON 字段匹配'
      : c.label?.startsWith('提取变量 · ') ? '提取变量'
      : c.label==='包含指定文本' ? '文本包含' : '断言';
    card.push(text(68,y,'#'+integer(n),24,muted),text(189,y,kind),
              text(889,y,c.passed?'通过':'失败',25,c.passed?'#006c57':'#b02b28',600));
  });
  if (scope) {
    const {documented, selected, executed, equality} = scope;
    const structure = Number.isSafeInteger(selected) && Number.isSafeInteger(equality) ? selected-equality : NaN;
    card.push(text(68,height-133,'文档字段 '+integer(documented)+' 项 · 已选 '+integer(selected)+
      ' 项（存在或类型 '+integer(structure)+'，值匹配 '+integer(equality)+'） · 已执行 '+integer(executed)+' 项',21,muted));
    const note = !executed ? '字段检查未执行，业务值未验证。'
      : !equality ? '仅检查字段存在或类型，未验证业务值。' : '仅报告已执行的检查，不代表所有业务条件均已验证。';
    card.push(text(68,height-97,note,21,muted));
  } else if (statusOnly) card.push(text(68,height-97,'校验范围：仅 HTTP 状态码，不代表业务结果通过。',21,muted));
  card.push(text(68,height-61,'由本次接口测试结果生成，非界面截图或录屏。未收到 HTTP 状态码时显示「—」。',21,muted),'</g></svg>');
  return card.join('\n');
}

export async function startServer({ port = 4321, targets = [] } = {}) {
  requireInput(Number.isInteger(port) && port >= 0 && port <= 65535, '端口无效。');
  const allowed = [...new Set(targets.map(normalizeTarget))];
  const [page, sample] = await Promise.all(['index.html', 'sample.md'].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  const fixture = await startFixture();
  const secret = randomBytes(24).toString('hex');
  let active, closing = false;
  const server = createServer({requestTimeout: 15000, headersTimeout: 10000}, async (req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + host;
    const nonce = randomBytes(18).toString('hex');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'");
    function json(code, value) {
      res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(value));
    }
    const frame = (type, data) => { if (!res.destroyed) res.write(JSON.stringify({type, data}) + '\n'); };
    try {
      if (closing) return json(503, {error:'服务已停止。'});
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return json(403, {error:'仅限本机同源访问。'});
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
        return res.end(page.replaceAll('APP_NONCE', nonce));
      }
      if (req.method === 'GET' && req.url === '/api/config') {
        return json(200, {secret, demo:fixture.baseUrl, targets:allowed, sample, maxCases:MAX_CASES});
      }
      if (req.method !== 'POST' || !['/api/parse','/api/run'].includes(req.url)) return json(404, {error:'地址无效。'});
      if (req.headers.origin !== origin || req.headers['x-md-session'] !== secret ||
          req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return json(403, {error:'会话无效，请刷新页面。'});
      const data = await readInput(req);
      const plan = parseMarkdown(data.markdown, data.specOptions);
      requireInput(plan.cases.length <= MAX_CASES, '一次至多 50 条用例，请拆分文档。');
      if (req.url === '/api/parse') return json(200, plan);
      requireInput(data.authorized === true, '请先确认测试授权。');
      if (plan.issues.length) {
        const {line, message} = plan.issues[0];
        throw new InputError('文档第 ' + line + ' 行：' + message);
      }
      // 界面直传变量原文，避免浏览器先行解析时吞掉重复键；兼容旧版对象格式。
      if (Object.hasOwn(data, 'variablesJson')) {
        requireInput(!Object.hasOwn(data, 'variables'), '不能同时提供 variables 和 variablesJson。');
        requireInput(typeof data.variablesJson === 'string', '运行变量必须为 JSON 文本。');
        try { data.variables = parseSafeJson(data.variablesJson.trim() || '{}'); }
        catch (err) { throw new InputError('运行变量：' + err.message); }
      }
      const {baseUrl, selection, variables = {}, allowWrite = false, timeoutMs = 5000} = data;
      requireInput([fixture.baseUrl, ...allowed].includes(baseUrl), '目标不在启动时指定的测试环境中。');
      requireInput(Array.isArray(selection) && selection.length > 0 && selection.length <= MAX_CASES &&
        selection.every((n,i) => Number.isInteger(n) && n >= 0 && n < plan.cases.length &&
          (!i || n > selection[i-1])), '请选择有效用例，不能重复或乱序。');
      requireInput(Number.isInteger(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 30000, '超时时间应为 500–30000 毫秒。');
      requireInput(isObject(variables) && Buffer.byteLength(JSON.stringify(variables)) <= 32768, '变量必须为 32 KB 以内的 JSON 对象。');
      if (plan.spec) {
        const keys = plan.spec.query.map((_, i) => 'specQuery'+i);
        if (plan.spec.login) keys.push('specCredential');
        requireInput(keys.every(k=>typeof variables[k]==='string' && variables[k].trim() && variables[k].length<=8192),
          '请在所选环境下补齐查询值和所需凭据。');
      }
      if (closing || res.destroyed) return;
      if (active) return json(409, {error:'已有一批测试在执行，请稍后再试。'});
      const stopper = active = new AbortController();
      res.once("close", () => { if (!res.writableEnded) stopper.abort(); });
      try {
        res.writeHead(200, {'Content-Type':'application/x-ndjson; charset=utf-8'});
        res.flushHeaders();
        const cases = selection.map(i => plan.cases[i]);
        let current = 0;
        const {summary} = await runCases({signal:stopper.signal, cases, baseUrl, variables, allowWrite:allowWrite === true, timeoutMs},
          result => {
            if (res.destroyed) throw new Error('client disconnected');
            const completedAt = new Date().toISOString();
            const {expect} = cases[current];
            const assertionScope = Object.keys(expect.json || {}).length || expect.rules?.length || expect.contains !== undefined
              ? 'explicit-content-checks' : 'http-status-only';
            const scoped = {...result, assertionScope};
            if (plan.spec) scoped.fieldSummary = {
              documented:plan.spec.fields.length, selected:expect.rules.length,
              executed:result.checks?.filter(c=>c.label.startsWith('JSON · ')).length || 0,
              equality:expect.rules.filter(r=>r.kind==='equals').length
            };
            const evidenceSvg = renderEvidence(scoped, selection[current++] + 1, completedAt, baseUrl === fixture.baseUrl);
            frame('result', {...scoped, completedAt, evidenceSvg});
          });
        frame('summary', summary);
        res.end();
      } finally { active = undefined; }
    } catch (e) {
      const message = e instanceof InputError ? e.message : '处理未完成。请检查文档、环境和变量，确认已有操作后再试。';
      if (res.headersSent) { frame('error', message); res.end(); }
      else if (!res.destroyed) json(e instanceof InputError ? 400 : 500, {error:message});
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
  } catch (error) {
    await fixture.close();
    throw error;
  }
  return {url:'http://127.0.0.1:' + server.address().port, close:async () => {
    closing = true;
    active?.abort();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await fixture.close();
  }};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options:{target:{type:'string', multiple:true},port:{type:'string'}}});
    const app = await startServer({targets:values.target, port:Number(values.port ?? process.env.PORT ?? 4321)});
    console.log('接口试验台已启动，请用本机浏览器打开 ' + app.url);
    console.log('按 Ctrl+C 停止。本机演示服务已就绪。');
  } catch (e) {
    console.error(e instanceof InputError ? e.message : e.code === 'EADDRINUSE' ? '端口已占用，请添加 --port 4322。' : '启动失败，请检查参数和项目文件。');
    process.exitCode = 1;
  }
}
