import { createServer } from 'node:http';
import { startServer, renderEvidence } from './server.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('本机 UI 接口：文档预览、同源与授权、并发、写入、断言失败', async () => {
const {url,close}=await startServer({port:0});
try{
 const home=await fetch(url), html=await home.text();
 assert.equal(home.status,200);
 assert(!html.includes('APP_NONCE'));
 const ids=[...html.matchAll(/id="([^"]+)"/g)].map(x=>x[1]);
 for(const [,id] of html.matchAll(/\$\('([^']+)'\)/g)) assert(ids.includes(id),id);
 const config=await (await fetch(url+'/api/config')).json();
 const {sample:markdown,secret,demo:baseUrl}=config;
 const post=(path,body,extra={})=>fetch(url+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json','X-MD-Session':secret,Origin:url,...extra},body:JSON.stringify(body)});
 const preview=await (await post('parse',{markdown})).json();
 assert.equal(preview.cases.length,3);assert.deepEqual(preview.issues,[]);
 const run={markdown,baseUrl,selection:[0,1,2],authorized:true,allowWrite:true};
 assert.equal((await post('run',run,{'X-MD-Session':'bad'})).status,403);
 assert.equal((await post('run',run,{Origin:'http://localhost'})).status,403);
 assert.equal((await post('run',{...run,authorized:false})).status,400);
 assert.equal((await post('run',{...run,baseUrl:'http://127.0.0.1:1'})).status,400);
 assert.equal((await post('run',{...run,markdown:'GET /health'})).status,400);
 const ambiguous='## 健康检查\n- 请求：GET /health\n- 预期状态码：200\n- 业务校验：ok 必须是 false';
 const blockedPreview=await (await post('parse',{markdown:ambiguous})).json();
 assert(blockedPreview.issues.some(x=>x.line===4));
 assert.equal((await post('run',{...run,markdown:ambiguous,selection:[0]})).status,400);
 const duplicate=ambiguous.replace('业务校验：ok 必须是 false','JSON 断言：{"ok":false,"ok":true}');
 assert.equal((await post('run',{...run,markdown:duplicate,selection:[0]})).status,400);
 const stream=async(res)=>{
 assert.equal(res.status,200);
 return (await res.text()).trim().split('\n').map(JSON.parse);
 };
 const response=await post('run',run);
 assert.equal((await post('run',run)).status,409);
 const lines=await stream(response);
 assert.equal(lines.length,4);assert.equal(lines.at(-1).data.passed,3);

 const deny=await stream(await post('run',{...run,allowWrite:false}));
 assert.equal(deny.at(-1).data.blocked,2);

 const fail=await stream(await post('run',{...run,selection:[0],markdown:markdown.replace('200','202')}));
 assert.equal(fail.at(-1).data.failed,1);
 const statusOnly=ambiguous.split('\n').slice(0,3).join('\n');
 const statusPreview=await (await post('parse',{markdown:statusOnly})).json();
 assert.equal(statusPreview.issues.length,0);
 assert(statusPreview.notices.length);
 const scope=await stream(await post('run',{...run,markdown:statusOnly,selection:[0]}));
 assert.equal(scope[0].data.assertionScope,'http-status-only');
 assert.match(scope[0].data.evidenceSvg,/仅 HTTP 状态码，不代表业务结果通过/);
 assert.equal(lines[0].data.assertionScope,'explicit-content-checks');
 assert.match(lines[1].data.evidenceSvg, /用例 #2   ·   POST/);
 assert.match(lines[1].data.evidenceSvg, /本机演示服务/);
 assert.match(lines[1].data.evidenceSvg, /断言通过   3 \/ 3/);
 assert.match(deny[1].data.evidenceSvg, /已拦截/);
 assert.match(fail[0].data.evidenceSvg, /断言失败/);
 assert.match(fail[0].data.evidenceSvg, /预期 202，实际 200/);
 assert.match(fail[0].data.evidenceSvg, new RegExp('耗时   '+fail[0].data.durationMs+' ms'));
 assert(fail[0].data.evidenceSvg.includes(fail[0].data.completedAt.replace('T',' ').replace('Z',' UTC')));
 assert.doesNotMatch(lines[1].data.evidenceSvg, /data.token|demo|password|login|127.0.0.1|<script/);


}finally{await close()}
});


test('结果证据图只接收白名单字段，不导出用例名、密钥、响应和业务断言值', () => {
  const secret = '<script>PRIVATE</script>';
  const checks = Array.from({length:20},(_,i)=>({label:'JSON · '+secret,passed:i<19,expected:secret,actual:secret}));
  const result = {name:secret,path:secret,method:secret,responsePreview:secret,message:secret,status:'failed',durationMs:5,checks};
  const svg = renderEvidence(result,4,'2026-01-01T00:00:00Z');
  assert.match(svg,/^<svg .*viewBox=/);
  assert.match(svg,/<\/svg>$/);
  assert.match(svg,/19 \/ 20/);
  assert.match(svg,/#20</);
  assert.match(svg,/失败优先/);
  assert.doesNotMatch(svg,/PRIVATE|script|href=|onload=/);
});

test('真实入口在 HTTP 400 时零发包：原始变量、外层 JSON、Markdown 数值和标题均严格校验', async t => {
  const sent=[];
  const target=createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    sent.push([req.method, req.url, body]);
    res.end('{"ok":true}');
  });
  await new Promise(resolve=>target.listen(0,'127.0.0.1',resolve));
  t.after(()=>target.close());
  const baseUrl='http://127.0.0.1:'+target.address().port;
  const app=await startServer({port:0,targets:[baseUrl]});
  t.after(app.close);
  const {secret}=await (await fetch(app.url+'/api/config')).json();
  const send=body=>fetch(app.url+'/api/run',{method:'POST',
    headers:{Origin:app.url,'Content-Type':'application/json','X-MD-Session':secret},body});
  const payload={markdown:'GET /a?id={{id}}\n状态码: 200\n## POST /b\n状态码: 200\n请求体: {"id":"{{id}}"}',
    authorized:true,allowWrite:true,selection:[0,1],baseUrl};
  const base=JSON.stringify(payload).slice(0,-1);
  for(const [body,error] of [
    [base+',"variables":{"id":9007199254740993}}',/请求参数.*长 ID/],
    [base+',"variables":{"id":1,"\\u0069d":2}}',/请求参数.*重复/],
    [base+',"allowWrite":false}',/重复/],
    [JSON.stringify({...payload,variablesJson:'{"id":9007199254740993}'}),/运行变量.*长 ID/],
    [JSON.stringify({...payload,variablesJson:'{"id":1,"id":2}'}),/运行变量.*重复/],
    [JSON.stringify({...payload,variablesJson:'{}',variables:{}}),/不能同时/],
    [JSON.stringify({...payload,variablesJson:'{"id":'}),/运行变量.*格式/],
    [JSON.stringify({...payload,markdown:payload.markdown.replace('"{{id}}"','9007199254740995')}),/第 5 行.*长 ID/],
    [JSON.stringify({...payload,selection:[0],markdown:'## GET /a\n状态码: 200\n### JSON 断言: {"ok":false}\n#### GET /b\n状态码: 200'}),/第 3 行.*标题/]
  ]) {
    const res=await send(body);
    assert.equal(res.status,400);
    const {error:message}=await res.json();
    assert.match(message,error);
    assert.doesNotMatch(message,/900719925/);
  }
  assert.deepEqual(sent,[]);
  const res=await send(JSON.stringify({...payload,variablesJson:'{"id":"9007199254740993"}'}));
  assert.equal(res.status,200);
  assert.equal(JSON.parse((await res.text()).trim().split('\n').at(-1)).data.passed,2);
  assert.deepEqual(sent,[['GET','/a?id=9007199254740993',''],['POST','/b','{"id":"9007199254740993"}']]);
});

test('拦截时证据图如实显示已选但未执行，拒绝回显任意字段内容', () => {
  const scope={documented:9,selected:2,equality:2,executed:0};
  const svg=renderEvidence({status:'blocked',fieldSummary:scope},1,'2026-01-01T00:00:00Z');
  assert.match(svg,/已执行 0 项/);
  assert.match(svg,/字段检查未执行，业务值未验证/);
  const forged=renderEvidence({status:'failed',fieldSummary:{...scope,documented:'<script>PRIVATE</script>'}},1,'2026-01-01T00:00:00Z');
  assert.doesNotMatch(forged,/PRIVATE|script/);
});
