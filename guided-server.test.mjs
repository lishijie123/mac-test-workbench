import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from './server.mjs';

const anon={id:'anonymous',alias:'匿名',anonymous:true,tags:[]};
const row=(n,extra={})=>({id:'scenario-'+n,status:200,confirmed:true,query:['demo'],
  identityId:['anonymous','A','A','B','A','C'][n-1],
  ...(n===2?{exampleConfirmed:true}:{}),
  ...(n>=3?{prerequisiteId:'scenario-2',prerequisiteConfirmed:true}:{}),...extra});

async function start(t,targets=[]) {
  const projectDir=await mkdtemp(join(tmpdir(),'guided-api-'));
  const app=await startServer({port:0,projectDir,targets});
  t.after(async()=>{await app.close();await rm(projectDir,{recursive:true,force:true});});
  const {secret,demo,guidedDemo}=await (await fetch(app.url+'/api/config')).json();
  assert.equal(demo,guidedDemo.baseUrl);
  assert.doesNotMatch(JSON.stringify(guidedDemo),/credential|Bearer |[0-9a-f]{40}/);
  const post=(path,data,extra={})=>fetch(app.url+'/api/'+path,{method:'POST',headers:{
    'Content-Type':'application/json','X-MD-Session':secret,Origin:app.url,...extra},body:JSON.stringify(data)});
  const run=async(path,data)=>{
    const res=await post(path,data), text=await res.text();
    assert.equal(res.status,200,text);
    assert.doesNotMatch(text,/Bearer |response-private|credential-private|query-marker|[0-9a-f]{40}/);
    const frames=text.trim().split('\n').map(JSON.parse);
    const summary=frames.pop();
    assert.equal(summary.type,'summary');
    assert.equal(summary.data.total,frames.length);
    return {summary:summary.data,results:Object.fromEntries(frames.map(r=>[r.data.id,r.data]))};
  };
  return {url:app.url,post,run,guidedDemo,projectDir};
}

test('向导是默认入口，旧页面仅在 /advanced；两页均严格同源并替换每次独立的 nonce',async t=>{
  const {url}=await start(t);
  const nonces=new Set();
  for (const [path,file] of [['/','guided.html'],['/advanced','index.html']]) {
    const page=await fetch(url+path);
    const html=await page.text();
    const nonce=page.headers.get('content-security-policy').match(/script-src 'nonce-([a-f0-9]+)'/)[1];
    nonces.add(nonce);
    assert.equal(page.status,200);
    assert.equal(page.headers.get('cache-control'),'no-store');
    assert.ok(html.includes('nonce="'+nonce+'"'));
    assert.equal(html,(await readFile(new URL(file,import.meta.url),'utf8')).replaceAll('APP_NONCE',nonce));
    for (const headers of [{Origin:'null'},{Origin:'https://example.invalid'},{'Sec-Fetch-Site':'cross-site'}])
      assert.equal((await fetch(url+path,{headers})).status,403);
  }
  assert.equal(nonces.size,2);
  for (const path of ['/advanced/','/advanced?x','/guided.html','/index.html'])
    assert.equal((await fetch(url+path)).status,404);
  assert.equal((await fetch(url+'/advanced',{headers:{'Sec-Fetch-Site':'same-site','Sec-Fetch-Dest':'document'}})).status,403);
});

test('目录练习使用本机真实 GET：6 点 4 请求、缺 C、错误、单项复测与登录阻断；凭据不出服务端',async t=>{
  const {post,run,guidedDemo}=await start(t);
  const {documents,baseUrl,identities,auth}=guidedDemo;
  const calls=[];
  const capture=({request})=>{
    if (request.getHeader('host')===new URL(baseUrl).host)
      calls.push([request.method,request.path,request.hasHeader('authorization'),request.hasHeader('cookie')]);
  };
  const channelHttp=channel('http.client.request.start');
  channelHttp.subscribe(capture);
  t.after(()=>channelHttp.unsubscribe(capture));
  const plan=await (await post('scenarios/parse',{documents})).json();
  assert.deepEqual(plan.scenarios.map(s=>s.line),[9,18,11,11,12,12]);
  const payload={documents,planId:plan.planId,baseUrl,auth,identities:[anon,...identities],
    authorized:true,guidedPreset:'normal',scenarios:[1,2,3,4,5,6].map(n=>row(n))};
  const path='scenarios/run';
  for(const invalid of [{authorized:false},{guidedPreset:'unknown'},{planId:''},
    {documents:[{...documents[0],markdown:documents[0].markdown+'\n'}]},
    {identities:[anon,{...identities[0],credential:'credential-private'},...identities.slice(1)]},
    {identities:[anon,{...identities[0],tags:[]},...identities.slice(1)]},
    {scenarios:[row(1,{query:['other']})],identities:[anon],readyOnly:true,auth:undefined},
    {scenarios:[row(1,{status:401})],identities:[anon],readyOnly:true,auth:undefined}])
    assert.equal((await post(path,{...payload,...invalid})).status,400);
  assert.deepEqual(calls,[]);
  const full=await run(path,payload);
  assert.equal(full.summary.passed,6);
  assert.equal(full.summary.requests,4);
  assert.deepEqual(calls,[false,true,true,true].map(auth=>['GET','/catalog/check?item=demo',auth,false]));
  const partial=await run(path,{...payload,readyOnly:true,identities:payload.identities.slice(0,-1),
    scenarios:payload.scenarios.slice(0,-1)});
  assert.equal(partial.summary.passed,5);
  assert.deepEqual(partial.summary.untestedIds,['scenario-6']);
  const retry={...payload,identities:[identities[2]],readyOnly:true,scenarios:[row(6)]};
  const bad=(await run(path,{...retry,guidedPreset:'wrong'})).results['scenario-6'];
  assert.equal(bad.status,'failed');
  assert.equal(bad.checks.at(-1).actual,0);
  assert.equal(bad.checks.at(-1).expected,1);
  assert.equal((await run(path,{...retry,guidedPreset:'expired'})).summary.blocked,1);
  assert.equal((await run(path,retry)).summary.passed,1);
  assert.equal(calls.length,10);
});

async function setupTarget(t) {
  const sent=[], state={};
  const target=createServer((req,res)=>{
    const id=req.headers.authorization?.at(-1);
    sent.push([id,req.url,req.headers.cookie]);
    res.writeHead(state.http??201,{'Content-Type':state.type??'application/json','Set-Cookie':'session=response-private',
      ...(state.redirect?{Location:'/never'}:{})});
    res.end(state.body??JSON.stringify({status:'1',data:{visibility:id==='A'?0:1,starred:id==='C'?1:0},
      extra:'response-private'}));
  });
  await new Promise(resolve=>target.listen(0,'127.0.0.1',resolve));
  t.after(()=>target.close());
  const baseUrl='http://127.0.0.1:'+target.address().port;
  const app=await start(t,[baseUrl]);
  const {post,guidedDemo}=app;
  const {projects}=await (await post('projects',{name:'回环练习',auth:'bearer',baseUrl,confirmedOrigin:baseUrl,authorized:true})).json();
  const documents=guidedDemo.documents.map(d=>({...d,markdown:d.markdown.replace('item=demo','param={}')}));
  const parse=async docs=>(await post('smart/parse',{documents:docs})).json();
  const {planId}=await parse(documents);
  const payload={documents,planId,baseUrl,confirmedOrigin:baseUrl,projectId:projects[0].id,
    identities:guidedDemo.identities.map(i=>({...i,credential:'credential-private-'+i.id})),
    authorized:true,auth:'bearer',readyOnly:true,scenarios:[2,3,4,5,6].map(n=>row(n,{status:null,query:['{}']}))};
  return {...app,state,sent,parse,payload};
}

test('登录向导仅验证业务：按身份合并，HTTP 201 仅记录，业务异常、无效 JSON、重定向不绿，单项独立复测',async t=>{
  const {sent,state,payload,run,projectDir}=await setupTarget(t);
  const path='guided/run';
  const {summary,results}=await run(path,payload);
  assert.equal(summary.passed,5);
  assert.deepEqual(summary.untestedIds,['scenario-1']);
  assert.deepEqual(sent,['A','B','C'].map(id=>[id,'/catalog/check?param=%7B%7D',undefined]));
  for(const item of Object.values(results)) {
    assert.equal(item.httpStatus,201);
    assert.equal(item.httpVerdict,'observed');
    assert.equal(item.assertionScope,'business-only');
    assert.ok(item.checks.every(c=>c.kind!=='http'));
    assert.match(item.evidenceSvg,/业务通过/);
    assert.match(item.evidenceSvg,/HTTP 仅记录/);
  }
  const retry={...payload,identities:payload.identities.slice(-1),scenarios:payload.scenarios.slice(-1)};
  for (const bad of [{http:302,redirect:true},{http:401},{http:403},{http:500},{http:204},{http:205},
    {type:'text/html'},{body:'{}'},{body:'{'},{body:'{"status":"1","status":"1","data":{"starred":1}}'},
    {body:'{"status":"401","data":{"starred":1}}'},{body:'{"status":1,"data":{"starred":1}}'},
    {body:'{"status":"1","data":{"starred":0.9999999999999999999}}'}]) {
    Object.assign(state,bad);
    const before=sent.length;
    const check=await run(path,retry);
    assert.equal(check.summary.passed,0);
    assert.equal(sent.length,before+1);
    for (const k of Object.keys(bad)) delete state[k];
  }
  const pass=await run(path,{...retry,confirmQuery:true,scenarios:[{...retry.scenarios[0],query:['query-marker']}]});
  assert.equal(pass.summary.passed,1);
  assert.equal(pass.summary.requests,1);
  assert.equal(pass.summary.untested,5);
  assert.deepEqual(sent.at(-1),['C','/catalog/check?param=query-marker',undefined]);
  assert.doesNotMatch(await readFile(join(projectDir,'projects.json'),'utf8'),/credential-private|response-private|query-marker|catalog/);
});

test('模板篡改、未授权、错项目、额外或不安全查询、缺登录前置均不发包；旧 API 不接受空 HTTP', async t=>{
  const {post,sent,payload,parse,guidedDemo}=await setupTarget(t);
  const {identities,scenarios,documents,baseUrl,projectId}=payload;
  const submit=extra=>post('guided/run',{...payload,...extra});
  for(const invalid of [{authorized:false},{confirmedOrigin:baseUrl+'/'},{projectId:undefined},
    {projectId:'stale'},{baseUrl:guidedDemo.baseUrl},{planId:'stale'},{auth:'header',header:'X-Token'},
    {guidedPreset:'normal'},{allowWrite:true},{readyOnly:false},{identities:[...identities,anon]},
    {identities:[...identities.slice(0,2),{...identities[2],credential:identities[0].credential}]},
    {identities:[...identities.slice(0,2),{...identities[2],credential:''}]},
    {identities:[...identities.slice(0,2),{...identities[2],tags:[]}]},
    ...[{status:200},{query:['{}','extra']},{query:['']},{query:['other']},{prerequisiteConfirmed:false},
      {prerequisiteId:'scenario-4'},{confirmed:false},{path:'/other'}].map(change=>({
      scenarios:[...scenarios.slice(0,-1),{...scenarios.at(-1),...change}]})),
    {confirmQuery:true,scenarios:scenarios.map(r=>({...r,query:['delete']}))},
    {scenarios:[{...scenarios[0],exampleConfirmed:false},...scenarios.slice(1)]}])
    assert.equal((await submit(invalid)).status,400);
  for (const markdown of [documents[0].markdown.replace('/catalog/check','/catalog/delete'),
      documents[0].markdown.replace('param={}','param={}&page=1'),
      documents[0].markdown.replace('| 响应参数 |','| 接口说明 | HTTP 200 |\n| 响应参数 |')]) {
    const docs=[{...documents[0],markdown}];
    assert.equal((await submit({documents:docs,planId:(await parse(docs)).planId})).status,400);
  }
  const {planId}=await (await post('scenarios/parse',{documents})).json();
  const {confirmedOrigin,...legacy}=payload;
  assert.equal((await post('scenarios/run',{...legacy,planId})).status,400);
  assert.equal((await submit({planId})).status,400);
  const testDemo={documents:guidedDemo.documents,baseUrl,authorized:true,auth:'bearer',guidedPreset:'normal',
    identities:[anon,...guidedDemo.identities],scenarios:[1,2,3,4,5,6].map(n=>row(n)),
    planId:(await (await post('scenarios/parse',{documents:guidedDemo.documents})).json()).planId};
  for(const attempt of [testDemo,{...testDemo,projectId}])
    assert.equal((await post('scenarios/run',attempt)).status,400);
  assert.deepEqual(sent,[]);
});
