// 本地工具只提供明确允许的测试环境，不根据导入的文档选择目的主机。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseMarkdown, parseSafeJson } from './parser.mjs';
import { runCases, preflightSpecBatch } from './runner.mjs';
import { parseDraftPlan, isDraftOnly } from './draft-plan.mjs';
import { parseSpecBatch } from './spec-batch.mjs';
import { projectStore, checkDestination, InputError, requireInput } from './project-config.mjs';
import { prepareGuided, prepareScenarios, previewScenarios, runScenarios } from './scenario-server.mjs';
import { previewSmart, prepareSmart } from './smart-server.mjs';
import { startFixture } from './fixture.mjs';

const MAX_DOC = 512 * 1024;
const MAX_CASES = 50;
const isObject = x => x && typeof x === 'object' && !Array.isArray(x);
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
  requireInput(isObject(data), '请提交有效的 JSON 对象。');
  return data;
}

// 离线草稿只接收文档。不读取项目、不生成执行签名、不向浏览器透传请求模板。
function previewDraft(data) {
  const {documents}=data;
  requireInput(Object.keys(data).length===1 && Array.isArray(documents) &&
    documents.length>0 && documents.length<=50,'仅接受 1 至 50 份 Markdown 文档。');
  let bytes=0;
  for (const doc of documents) {
    requireInput(isObject(doc) && Object.keys(doc).length===2 && typeof doc.name==='string' &&
      doc.name.trim() && doc.name.length<=255 && !/[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(doc.name) &&
      !/^\.{1,2}$/.test(doc.name) && typeof doc.markdown==='string' && doc.markdown.trim(),
      '仅接受文件名与 Markdown 正文，不能包含路径、空文档或额外指令。');
    bytes+=Buffer.byteLength(doc.markdown);
    requireInput(bytes<=MAX_DOC,'草稿文档合计不能超过 512 KiB。');
  }
  const {drafts,issues}=parseDraftPlan(documents);
  // 只交付结构信息与来源行号。规则中只允许必填标记或文档明确的加密类型编号。
  const fields=rows=>rows.map(({name,path,type,line,required,example,exampleLine,defaultCandidate,rules})=>({
    name,path,type,line,required,example:example===true,exampleLine,
    defaultCandidate:Number.isInteger(defaultCandidate) && defaultCandidate>=1 && defaultCandidate<=100 ? defaultCandidate : null,
    rules:rules.filter(r=>r.kind==='required' && typeof r.value==='boolean' ||
      r.kind==='fixed' && Number.isInteger(r.value) && r.value>=0 && r.value<=9)
      .map(({kind,value,line})=>({kind,value,line}))
  }));
  return {format:'draft-plan',displayOnly:true,executable:false,cases:[],issues,
    drafts:drafts.map(d=>({
      id:d.id,displayOnly:true,executable:false,source:d.source,sourceIndex:d.sourceIndex,line:d.line,
      name:d.name,method:d.method,path:d.path,login:d.login,riskCodes:d.riskCodes,risks:d.risks,missing:d.missing,
      headers:fields(d.headers),query:fields(d.query),body:fields(d.body),inputs:fields(d.inputs),fields:fields(d.fields),
      candidates:d.candidates.map(({id,name,kind,origin,section,path,line,reason})=>
        ({id,name,kind,origin,section,path,line,reason}))
    }))};
}

// 运行时依据原文重新识别，不依赖客户端传来的 displayOnly 或先前预览结果。
function blockOfflineSpec(data) {
  const docs=Object.hasOwn(data,'documents') ? data.documents : [{name:'document.md',markdown:data.markdown}];
  let bytes=0;
  return Array.isArray(docs) && docs.length<=50 && docs.every(d=>typeof d?.markdown==='string' &&
    (bytes+=Buffer.byteLength(d.markdown))<=MAX_DOC) && isDraftOnly(docs);
}

function parseInput(data) {
  if (Object.hasOwn(data,'documents')) {
    const allowed = ['documents','batchOptions','authorized','projectId','baseUrl','readyOnly','variables','variablesJson','timeoutMs'];
    requireInput(Object.keys(data).every(k=>allowed.includes(k)), '批量规格只使用原文和逐项确认内容，不接受额外指令。');
    return parseSpecBatch(data.documents, data.batchOptions);
  }
  requireInput(!Object.hasOwn(data,'batchOptions') && !Object.hasOwn(data,'readyOnly'), '批量规格必须提交原始文件。');
  // 标准用例和单表也只能用原文；即使未指定项目，也不能夹带可执行模板或草稿。
  const allowed=['markdown','specOptions','selection','authorized','projectId','baseUrl','allowWrite','variables','variablesJson','timeoutMs'];
  requireInput(Object.keys(data).every(k=>allowed.includes(k)), '项目运行不能携带额外配置。');
  requireInput(typeof data.markdown === 'string' && data.markdown.trim(), '请先导入 Markdown。');
  requireInput(Buffer.byteLength(data.markdown) <= MAX_DOC, '单份文档不能超过 512 KB。');
  return parseMarkdown(data.markdown, data.specOptions);
}

function validateSpecInputs(rows, variables, project, exact) {
  const keys = [];
  for (const {spec,options} of rows) {
    keys.push(...spec.queryKeys);
    if (!spec.login) continue;
    keys.push(spec.credentialKey);
    if (project) requireInput(options.auth===project.auth && options.header===project.header,
      '登录方式或请求头与所选项目不符，请重新确认。');
    requireInput(typeof variables[spec.credentialKey]==='string' &&
      /^[\x20-\x7e]+$/.test(variables[spec.credentialKey]) &&
      variables[spec.credentialKey].trim()===variables[spec.credentialKey],
      '请在所选环境下补齐有效的登录凭据（单行可打印 ASCII，首尾无空格）。');
  }
  requireInput(keys.every(k=>typeof variables[k]==='string' && variables[k].trim() && variables[k].length<=8192) &&
    (!exact || Object.keys(variables).length===keys.length), '请在所选环境下补齐查询值和所需凭据，不要提交未选项的变量。');
}

function selectBatch(plan, data) {
  requireInput(Array.isArray(data.batchOptions) && plan.cases.length>0 &&
    data.batchOptions.length===plan.cases.length, '请先确认要运行的接口和断言。');
  const rows=plan.cases.map((item,i)=>{
    const spec=plan.specs.find(s=>s.id===item.id);
    const options=data.batchOptions[i];
    requireInput(spec && options.id===item.id && item.method==='GET', '批量规格与确认项不一致。');
    return {spec,options};
  });
  requireInput(data.readyOnly===undefined || typeof data.readyOnly==='boolean','请明确是否仅运行就绪项。');
  requireInput(rows.length===plan.specs.length || data.readyOnly===true,
    '存在未选择或待补项。请补齐全部接口，或明确选择仅运行就绪项。');
  return rows;
}

// Evidence is an allow-list projection, never a redaction of the raw document.
export function renderEvidence(result, number, completedAt, demo = false) {
  const palette = new Map([
    ['passed', ['通过', '#006c57']], ['failed', ['断言失败', '#b02b28']],
    ['error', ['请求错误', '#a32c47']], ['blocked', ['已拦截', '#8c510c']]
  ]);
  let [status, accent] = palette.get(result.status) ?? ['未知', '#4c5971'];
  const businessOnly=result.assertionScope==='business-only';
  if (businessOnly && result.status==='passed') status='业务通过';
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
    text(68,291,(businessOnly?'HTTP 仅记录   ':'HTTP 状态码   ')+http(result.httpStatus),30,ink,600),
    text(561,291,'耗时   '+integer(result.durationMs)+' ms',30,ink,600),
    '<path d="M68 326H1012" stroke="#dce4e9" stroke-width="2"/>',
    text(68,375,'断言通过   '+checks.filter(c=>c.passed).length+' / '+checks.length,26,ink,600),
    text(581,375,checks.length>12?'仅展示前 12 项，失败优先':'已隐藏字段名和业务值',22,muted)
  ];
  if (!shown.length) card.push(text(68,431,'没有可用的断言结果',24,muted));
  shown.forEach(({c,n},i) => {
    const y=431 + 56*i;
    const kind = c.label==='HTTP 状态码' ? 'HTTP 状态码     预期 '+http(c.expected)+'，实际 '+http(c.actual)
      : c.kind==='prerequisite' ? '登录前置'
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

export async function startServer({ port = 4321, targets = [], projectDir } = {}) {
  const store = projectStore(projectDir);
  requireInput(Number.isInteger(port) && port >= 0 && port <= 65535, '端口无效。');
  const allowed = [...new Set(targets.map(normalizeTarget))];
  const [guided, page, sample] = await Promise.all(['guided.html', 'index.html', 'sample.md'].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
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
      const dashboard=req.method==='GET' && req.url==='/' && !req.headers.origin &&
        req.headers['sec-fetch-site']==='same-site' && req.headers['sec-fetch-mode']==='navigate' &&
        req.headers['sec-fetch-dest']==='document';
      if (req.headersDistinct.host?.length!==1 || req.headers.host!==host ||
          (req.headers.origin!==undefined && req.headers.origin!==origin) ||
          (!dashboard && ![undefined,'none','same-origin'].includes(req.headers['sec-fetch-site'])))
        return json(403, {error:'仅限本机同源访问。'});
      if (req.method === 'GET' && (req.url === '/' || req.url === '/advanced')) {
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
        return res.end((req.url==='/' ? guided : page).replaceAll('APP_NONCE', nonce));
      }
      if (req.method === 'GET' && req.url === '/api/config') {
        const guidedDemo={...fixture.catalog.config,baseUrl:fixture.baseUrl};
        const config={secret, guidedDemo, demo:fixture.baseUrl, targets:allowed, sample, maxCases:MAX_CASES, projects:[]};
        try { config.projects=store.list(); }
        catch (e) { if (!(e instanceof InputError)) throw e; config.projectError=e.message; }
        return json(200, config);
      }
      if (req.method !== 'POST' || !['/api/draft/parse','/api/parse','/api/run','/api/projects','/api/projects/delete','/api/scenarios/parse','/api/scenarios/run','/api/smart/parse','/api/smart/run','/api/guided/run'].includes(req.url)) return json(404, {error:'地址无效。'});
      if (req.headers.origin !== origin || req.headers['x-md-session'] !== secret ||
          req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return json(403, {error:'会话无效，请刷新页面。'});
      const data = await readInput(req);
      if (closing || res.destroyed) return;
      const guidedRun=Object.hasOwn(data,'guidedPreset');
      requireInput(!guidedRun || req.url==='/api/scenarios/run','合成练习只允许使用本机状态检查。');
      if (req.url==='/api/projects' || req.url==='/api/projects/delete') {
        if (active) return json(409,{error:'请先结束当前测试再管理项目。'});
        const projects=req.url==='/api/projects' ? store.add(data,origin,fixture.baseUrl) : store.remove(data);
        return json(200,{projects});
      }
      if (req.url==='/api/draft/parse') return json(200,previewDraft(data));
      if (blockOfflineSpec(data)) {
        const message='该规格仅支持离线草稿，不能执行。请回到向导查看待确认条件。';
        requireInput(req.url.endsWith('/parse'),message);
        return json(200,{format:'draft-only',displayOnly:true,executable:false,
          cases:[],specs:[],scenarios:[],manual:[],notices:[],issues:[{source:'文档',line:1,message}],
          smart:{mode:'unavailable',ready:false,reason:message}});
      }
      if (req.url==='/api/smart/parse') return json(200,previewSmart(data,secret));
      if (req.url==='/api/scenarios/parse') return json(200,previewScenarios(data,secret));
      const guidedLogin=req.url==='/api/guided/run';
      const scenarioRun=guidedLogin || req.url==='/api/scenarios/run';
      const smartRun=req.url==='/api/smart/run';
      const plan = scenarioRun || smartRun ? null : parseInput(data);
      const batch = plan?.format==='spec-batch';
      if (plan) requireInput(plan.cases.length <= MAX_CASES, '一次至多 50 条用例，请拆分文档。');
      if (req.url === '/api/parse') return json(200, plan);
      requireInput(data.authorized === true, '请先确认测试授权。');
      if (plan?.issues.length) {
        const {line, message} = plan.issues[0];
        throw new InputError('文档第 ' + line + ' 行：' + message);
      }
      // 界面直传变量原文，避免浏览器先行解析时吞掉重复键；兼容旧版对象格式。
      if (plan && Object.hasOwn(data, 'variablesJson')) {
        requireInput(!Object.hasOwn(data, 'variables'), '不能同时提供 variables 和 variablesJson。');
        requireInput(typeof data.variablesJson === 'string', '运行变量必须为 JSON 文本。');
        try { data.variables = parseSafeJson(data.variablesJson.trim() || '{}'); }
        catch (err) { throw new InputError('运行变量：' + err.message); }
      }
      const {baseUrl, variables = {}, allowWrite = false, timeoutMs = 5000} = data;
      let project;
      if (Object.hasOwn(data,'projectId')) {
        project=store.list().find(p=>p.id===data.projectId);
        requireInput(project && project.baseUrl===baseUrl, '项目不存在或目标已变更，请重新选择测试环境。');
        checkDestination(baseUrl,origin,fixture.baseUrl);
      } else requireInput([fixture.baseUrl, ...allowed].includes(baseUrl), '目标不在启动时指定的测试环境中。');
      requireInput(Number.isInteger(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 30000, '超时时间应为 500–30000 毫秒。');
      let observation, selectedScenarios, selection, selected;
      if (smartRun) {
        observation=prepareSmart(data,secret,project);
      } else if (guidedLogin) {
        selectedScenarios=prepareGuided(data,secret,project);
      } else if (scenarioRun) {
        const payload=guidedRun ? fixture.catalog.prepare(data,fixture.baseUrl) : data;
        requireInput(payload,'合成练习仅接受原始样例、内置身份与固定的本机环境。');
        selectedScenarios=prepareScenarios(payload,secret,project);
      } else {
        selected=batch ? selectBatch(plan,data) : null;
        selection=batch ? plan.cases.map((_,i)=>i) : data.selection;
        requireInput(Array.isArray(selection) && selection.length > 0 && selection.length <= MAX_CASES &&
          selection.every((n,i) => Number.isInteger(n) && n >= 0 && n < plan.cases.length &&
            (!i || n > selection[i-1])), '请选择有效用例，不能重复或乱序。');
        requireInput(isObject(variables) && Object.values(variables).every(v=>v===null || typeof v!=='object') &&
          Buffer.byteLength(JSON.stringify(variables)) <= (batch ? 1024*1024 : 32768),
          batch ? '批量变量必须为 1 MiB 以内的简单 JSON 对象。' : '变量必须为 32 KB 以内的简单 JSON 对象。');
        if (batch) {
          validateSpecInputs(selected,variables,project,true);
          try { preflightSpecBatch(plan.cases,baseUrl,variables); }
          catch (e) { throw new InputError(e.message); }
        } else if (plan.spec) {
          const spec={...plan.spec, queryKeys:plan.spec.query.map((_,i)=>'specQuery'+i), credentialKey:'specCredential'};
          validateSpecInputs([{spec,options:data.specOptions}],variables,project,false);
        }
      }
      if (closing || res.destroyed) return;
      if (active) return json(409, {error:'已有一批测试在执行，请稍后再试。'});
      const stopper = active = new AbortController();
      res.once("close", () => { if (!res.writableEnded) stopper.abort(); });
      try {
        if (smartRun) {
          const result=await observation(timeoutMs,stopper.signal);
          if (!res.destroyed) json(200,result);
          return;
        }
        res.writeHead(200, {'Content-Type':'application/x-ndjson; charset=utf-8'});
        res.flushHeaders();
        if (scenarioRun) {
          const summary=await runScenarios(selectedScenarios,{baseUrl,timeoutMs,signal:stopper.signal},(result,number)=>{
            if (res.destroyed) throw new Error('client disconnected');
            const completedAt=new Date().toISOString();
            const evidenceSvg=renderEvidence(result,number,completedAt,baseUrl===fixture.baseUrl);
            frame('result',{...result,completedAt,evidenceSvg});
          });
          frame('summary',summary);
          return res.end();
        }
        const cases = selection.map(i => plan.cases[i]);
        let current = 0;
        const {summary} = await runCases({signal:stopper.signal, cases, baseUrl, variables, allowWrite:allowWrite === true, timeoutMs, specBatch:batch},
          result => {
            if (res.destroyed) throw new Error('client disconnected');
            const completedAt = new Date().toISOString();
            const {expect} = cases[current];
            const assertionScope = Object.keys(expect.json || {}).length || expect.rules?.length || expect.contains !== undefined
              ? 'explicit-content-checks' : 'http-status-only';
            const scoped = {...result, assertionScope};
            const spec=batch ? selected[current].spec : plan.spec;
            if (batch) Object.assign(scoped,{specId:spec.id,sourceIndex:spec.sourceIndex,sourceLine:spec.line});
            if (spec) scoped.fieldSummary = {
              documented:spec.fields.length, selected:expect.rules.length,
              executed:result.checks?.filter(c=>c.label.startsWith('JSON · ')).length || 0,
              equality:expect.rules.filter(r=>r.kind==='equals').length
            };
            const number=batch ? plan.specs.indexOf(spec)+1 : selection[current]+1;
            current++;
            const evidenceSvg = renderEvidence(scoped, number, completedAt, baseUrl === fixture.baseUrl);
            frame('result', {...scoped, completedAt, evidenceSvg});
          });
        if (batch) {
          const untestedIds=plan.specs.filter(spec=>!selected.some(row=>row.spec===spec)).map(spec=>spec.id);
          Object.assign(summary,{documented:plan.specs.length,untested:untestedIds.length,untestedIds});
        }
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
