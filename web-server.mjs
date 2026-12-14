// 本机 Web 控制台。文档仅描述站内步骤，不能决定测试主机或下载路径。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { readFile, open, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseSafeJson } from './parser.mjs';
import { parseWebMarkdown } from './web-parser.mjs';
import { runWebCases } from './web-runner.mjs';
import { startWebFixture } from './web-fixture.mjs';

const token = () => randomBytes(24).toString('hex');
const record = x => !!x && typeof x === 'object' && !Array.isArray(x);
class InputError extends Error {}
function check(condition, message) {
  if (!condition) throw new InputError(message);
}
function target(value) {
  const message = '--target 仅接受 http(s)://主机[:端口]，不能含路径、凭据或查询。';
  check(typeof value === 'string' && /^https?:\/\/[^\s\\/?#@%]+\/?$/i.test(value), message);
  try { return new URL(value).origin; } catch { throw new InputError(message); }
}
async function body(req) {
  const chunks = [];
  let size = 0, data;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= 4 * 1024 * 1024, '请求内容过大。');
    chunks.push(chunk);
  }
  try { data = parseSafeJson(Buffer.concat(chunks).toString()); }
  catch (err) { throw new InputError('请求参数：' + err.message); }
  check(record(data), '请提交 JSON 对象。');
  return data;
}

// 下载时仍校验类型、文件身份和文件头；只使用执行器登记的本轮文件名。
const media = {
  screenshot: {ext:'png', type:'image/png', valid:b => b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) && b.toString('ascii',12,16)==='IHDR'},
  video: {ext:'webm', type:'video/webm', valid:b => b.readUInt32BE(0)===0x1a45dfa3 && b.includes(Buffer.from('4282847765626d','hex'))}
};
async function inspect(dir, name, kind, identity) {
  const format = media[kind];
  if (!dir || typeof name !== 'string' || !/^[a-z0-9_-]{1,96}\.[a-z]+$/i.test(name) || !name.endsWith('.'+format.ext)) return null;
  let file;
  try {
    file = await open(join(dir,name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    const {dev,ino,size,mtimeMs,nlink} = stat;
    const key = [dev,ino,size,mtimeMs].join(':');
    if (!(stat.isFile() && nlink===1 && size>=32 && (!identity || key===identity))) throw new Error();
    const h = Buffer.alloc(Math.min(size,256));
    await file.read(h,0,h.length,0);
    if (!format.valid(h)) throw new Error();
    return {file,key,size,format};
  } catch { await file?.close().catch(()=>{}); return null; }
}
export async function startWebServer({port=4322, targets=[], runner=runWebCases}={}) {
  check(Number.isInteger(port) && port>=0 && port<=65535, '无效端口。');
  const allowed = [...new Set(targets.map(target))];
  const [page,sample] = await Promise.all(['web-index.html','web-sample.md'].map(f=>readFile(new URL(f,import.meta.url),'utf8')));
  const fixture = await startWebFixture();
  const secret = token(), downloads = new Map();
  let current, dir, closing = false;
  async function clean() {
    downloads.clear();
    if (dir) { await rm(dir,{recursive:true,force:true}); dir=undefined; }
  }
  const server = createServer({requestTimeout:15000,headersTimeout:10000}, async (req,res) => {
    const nonce=token();
    const json=(code,value)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
    const frame=(type,data)=>{if (!res.destroyed) res.write(JSON.stringify({type,data})+'\n');};
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'");
    try {
      if (closing) return json(503,{error:'服务已停止。'});
      const host='127.0.0.1:'+server.address().port, origin='http://'+host;
      const fromDashboard=req.url==='/' && req.method==='GET' && !req.headers.origin &&
        req.headers['sec-fetch-site']==='same-site' && req.headers['sec-fetch-mode']==='navigate' &&
        req.headers['sec-fetch-dest']==='document';
      if (req.headersDistinct.host?.length!==1 || req.headers.host!==host || (req.headers.origin!==undefined && req.headers.origin!==origin) ||
        (!fromDashboard && ![undefined,'none','same-origin'].includes(req.headers['sec-fetch-site']))) return json(403,{error:'仅限本机同源访问。'});
      if (req.method==='GET' && req.url==='/') {
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
        return res.end(page.replaceAll('APP_NONCE',nonce));
      }
      if (req.method==='GET' && req.url==='/api/config') return json(200,{secret,sample,demo:fixture.baseUrl,targets:allowed.filter(t=>t!==origin)});
      if (req.method!=='POST' || !['/api/download','/api/parse','/api/run'].includes(req.url)) return json(404,{error:'没有这个地址。'});
      if (req.headers.origin!==origin || req.headers['x-web-session']!==secret ||
        req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json') return json(403,{error:'会话无效，请刷新页面。'});
      const data=await body(req);
      if (req.url==='/api/download') {
        const entry=downloads.get(data.id);
        const info=entry && await inspect(dir,entry.name,entry.kind,entry.key);
        if (!info || downloads.get(data.id)!==entry) {
          await info?.file.close();
          return json(404,{error:'证据已失效，请在下一批开始前下载。'});
        }
        res.writeHead(200,{'Content-Type':info.format.type,'Content-Length':info.size,'Content-Disposition':'attachment; filename="'+entry.name+'"'});
        await pipeline(info.file.createReadStream({start:0}),res);
        return;
      }
      const {markdown,selection,baseUrl,timeoutMs=5000}=data;
      check(typeof markdown==='string' && markdown.trim() && Buffer.byteLength(markdown)<=512*1024,'请提供不超过 512 KB 的 Markdown 文档。');
      const plan=parseWebMarkdown(markdown);
      if (req.url==='/api/parse') return json(200,plan);
      check(data.authorized===true,'请先确认有权测试这个环境。');
      check(!plan.issues.length && plan.cases.length>0 && plan.cases.length<=20 &&
        plan.cases.every(c=>c.steps.length<=30),'文档未完全识别，请先修正后再运行。');
      check(baseUrl!==origin && (baseUrl===fixture.baseUrl || allowed.includes(baseUrl)),'目标不在启动时指定的环境中。');
      check(Array.isArray(selection) && selection.length && selection.length<=20 &&
        selection.every((n,i)=>Number.isInteger(n) && n>=0 && n<plan.cases.length && (!i || n>selection[i-1])),'请选择有效用例，不可重复或乱序。');
      const cases=selection.map(i=>plan.cases[i]);
      const allowAction=data.allowAction===true, captureEvidence=data.captureEvidence===true, recordVideo=data.recordVideo===true;
      check(allowAction || !cases.some(c=>c.steps.some(s=>['click','fill'].includes(s.action))),'包含点击或填写。请单独允许操作，或取消选择相关用例。');
      check(!recordVideo || captureEvidence,'录屏需先开启截图取证。');
      check(Number.isInteger(timeoutMs) && timeoutMs>=500 && timeoutMs<=30000,'单步超时应为 500 至 30000 毫秒。');
      // 浏览器直传原文，避免先行解析吞掉重复键；旧版仍可传对象。
      let {variables={}}=data;
      if (Object.hasOwn(data,'variablesJson')) {
        check(!Object.hasOwn(data,'variables'),'不能同时提供 variables 和 variablesJson。');
        check(typeof data.variablesJson==='string','运行变量必须为 JSON 文本。');
        try { variables=parseSafeJson(data.variablesJson.trim() || '{}'); }
        catch (err) { throw new InputError('运行变量：' + err.message); }
      }
      check(record(variables) && Object.keys(variables).length<=100 &&
        Object.entries(variables).every(([k,v])=>/^[a-zA-Z_][a-zA-Z_0-9]{0,63}$/.test(k) &&
        !['constructor','prototype','__proto__'].includes(k) && typeof v==='string' && v.length<=8192) &&
        Buffer.byteLength(JSON.stringify(variables))<=32768,
        '变量名使用英文字母、数字或下划线，值为不超过 8192 字符的字符串，最多 100 项、共 32 KB。');
      if (current) return json(409,{error:'已有测试在运行，请等它结束。'});
      const controller=new AbortController();
      current=controller;
      res.once('close',()=>{ if (!res.writableEnded) controller.abort(); });
      try {
        await clean();
        if (captureEvidence) dir=await mkdtemp(join(tmpdir(),'web-evidence-'));
        if (res.destroyed || closing) return;
        res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8'});
        res.flushHeaders();
        frame('start',{total:cases.length});
        let sent=0;
        const {results,summary}=await runner({cases,baseUrl,variables,timeoutMs,allowAction,captureEvidence,recordVideo,
          signal:controller.signal,artifactDir:dir}, result=>{
          if (!controller.signal.aborted) frame('progress',{completed:++sent,status:result.status,name:result.name});
        });
        if (controller.signal.aborted) return;
        for (const result of results) {
          const {artifacts,...report}=result;
          const links={};
          for (const kind of captureEvidence ? (recordVideo?['screenshot','video']:['screenshot']) : []) {
            const name=artifacts?.[kind];
            const info=await inspect(dir,name,kind);
            if (!info) continue;
            await info.file.close();
            const id=token();
            downloads.set(id,{kind,name,key:info.key});
            links[kind]=id;
          }
          frame('result',{...report,artifacts:links});
        }
        frame('summary',summary);
        res.end();
      } finally {
        if (controller.signal.aborted) await clean().catch(()=>{});
        current=undefined;
      }
    } catch (e) {
      const message = e instanceof InputError ? e.message : '处理未完成。请检查浏览器和文档，确认已发生的操作再决定是否重新运行。';
      if (res.destroyed) return;
      if (!res.headersSent) json(e instanceof InputError?400:500,{error:message});
      else {frame('error',message);res.end();}
    }
  });
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject); server.listen(port,'127.0.0.1',resolve);});
  } catch(e) {await fixture.close();throw e;}
  return {url:'http://127.0.0.1:'+server.address().port,close:async()=>{
    closing=true;
    current?.abort();
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    while (current) await new Promise(r=>setTimeout(r,20));
    await clean();
    await fixture.close();
  }};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const {values}=parseArgs({options:{target:{type:'string',multiple:true},port:{type:'string'}}});
    const app=await startWebServer({port:Number(values.port??4322),targets:values.target});
    console.log('网页试验台已启动：'+app.url+'   按 Ctrl+C 停止。');
    const shutdown=()=>app.close().catch(()=>{console.error('临时文件清理失败。');process.exitCode=1;});
    process.once('SIGINT',shutdown); process.once('SIGTERM',shutdown);
  } catch(e) {
    console.error(e instanceof InputError ? e.message : e.code==='EADDRINUSE'?'端口已占用，请指定 --port 4323。':'启动失败，请检查参数和项目文件。');
    process.exitCode=1;
  }
}
