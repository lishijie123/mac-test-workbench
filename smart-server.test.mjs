import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startServer } from './server.mjs';

// 纯合成数据。仅向回环目标发包，私有 IPv4 测试只做项目登记与拒绝校验。
const sample=[
  '# 目录条目状态','| 地址 | 本机模拟 |','|---|---|','| 接口地址 | /catalog/check |',
  '| 请求方式 | HTTP/GET |','| 是否登录 | 是 |','| 入参示例 | url?param={} |',
  '| 响应参数 | 参数名称 | 参数类型 | 参数说明 |','| status | String | 401=未登录 |',
  '| data | object | 条目 |','| --visibility | integer | 可见性：0=隐藏，1=展示 |',
  '| --starred | int | 收藏状态：0=未收藏，1=已收藏 |',
  '| 响应示例 | {"status":"1","data":{"visibility":1,"starred":0}} |'
].join('\n');

async function fixture(t) {
  const sent=[], state={};
  const target=createServer((req,res)=>{
    const {authorization,cookie}=req.headers;
    sent.push({method:req.method,url:req.url,authorization,cookie,custom:req.headers['x-qa']});
    if (state.hang) { state.hang(res); return; }
    res.writeHead(state.http??200,{'Set-Cookie':'session=response-marker',
      ...(state.type!==null?{'Content-Type':state.type??'application/json'}:{}),
      ...(state.redirect?{Location:'/never'}:{})});
    res.end(state.body??JSON.stringify({status:authorization || req.headers['x-qa']?'1':'401',
      data:{visibility:1,starred:0},secret:'response-marker'}));
  });
  await new Promise(r=>target.listen(0,'127.0.0.1',r));
  const baseUrl='http://127.0.0.1:'+target.address().port;
  const projectDir=await mkdtemp(join(tmpdir(),'smart-api-'));
  const app=await startServer({port:0,projectDir});
  t.after(async()=>{
    await app.close();
    await new Promise(r=>{target.close(r);target.closeAllConnections();});
    await rm(projectDir,{recursive:true,force:true});
  });
  const {secret,demo}=await (await fetch(app.url+'/api/config')).json();
  const post=(path,data,headers={},signal)=>fetch(app.url+'/api/'+path,{method:'POST',headers:{
    Origin:app.url,'Content-Type':'application/json','X-MD-Session':secret,...headers},body:JSON.stringify(data),signal});
  const register=async(auth,origin=baseUrl)=>{
    const response=await post('projects',{name:'项目 '+auth,auth,baseUrl:origin,confirmedOrigin:origin,
      authorized:true,...(auth==='header'?{header:'X-QA'}:{}),...(origin===baseUrl?{}:{allowPrivateHttp:true})});
    assert.equal(response.status,200);
    return (await response.json()).projects.at(-1).id;
  };
  const projectId=await register('bearer');
  const preview=async(markdown=sample)=>{
    const documents=[{name:'catalog.md',markdown}];
    const plan=await (await post('smart/parse',{documents})).json();
    const payload={documents,planId:plan.planId,id:plan.smart.anonymousId,baseUrl,projectId,mode:'anonymous',
      authorized:true,confirmedOrigin:baseUrl,confirmExample:true};
    return {plan,payload};
  };
  const {plan,payload}=await preview();
  assert.equal(plan.smart.ready,true);
  assert.equal(plan.smart.status,null);
  assert.deepEqual(plan.smart.query,[{name:'param',value:'{}'}]);
  assert.equal(plan.scenarios.length,6);
  assert.deepEqual(sent,[]);
  const login={mode:'login',id:plan.smart.loginId,auth:'bearer',credential:'credential-marker'};
  const submit=(change,headers,signal)=>post('smart/run',{...payload,...change},headers,signal);
  const run=async change=>{
    const response=await submit(change);
    const text=await response.text();
    assert.equal(response.status,200,text);
    assert.doesNotMatch(text,/credential-marker|response-marker|query-marker|catalog\.md|127\.0\.0\.1|Bearer|passed/);
    return JSON.parse(text);
  };
  return {sent,state,preview,post,submit,run,login,payload,register,projectDir,demo};
}

test('智能首测：预览零请求，空对象编码一次；登录单独确认，匿名不继承 Cookie 和凭据',async t=>{
  const {sent,run,login,register,projectDir}=await fixture(t);
  const first=await run();
  assert.deepEqual(sent,[{method:'GET',url:'/catalog/check?param=%7B%7D',authorization:undefined,cookie:undefined,custom:undefined}]);
  assert.deepEqual([first.httpVerdict,first.actualHttp,first.expectedHttp],['observed',200,null]);
  assert.deepEqual([first.businessVerdict,first.expected,first.actual],['matched','401','401']);
  assert.equal(first.requests,1);
  assert.equal(first.untestedIds.length,5);
  const observed=await run({...login,confirmExample:false});
  assert.equal(observed.businessVerdict,'unverified');
  assert.equal(observed.expected,null);
  assert.equal(observed.untestedIds.length,6);
  assert.equal(sent.at(-1).authorization,'Bearer credential-marker');
  const checked=await run(login);
  assert.equal(checked.businessVerdict,'matched');
  assert.equal(checked.actual,'1');
  assert.equal(checked.untestedIds.length,5);
  assert.ok(checked.untestedIds.includes('scenario-5'));
  const projectId=await register('header');
  const custom=await run({...login,projectId,auth:'header',header:'X-QA'});
  assert.equal(custom.businessVerdict,'matched');
  assert.equal(sent.at(-1).custom,'credential-marker');
  assert.equal(sent.at(-1).authorization,undefined);
  await run({query:['query-marker'],confirmQuery:true});
  assert.equal(sent.length,5);
  assert.equal(sent.at(-1).url,'/catalog/check?param=query-marker');
  assert.equal(sent.at(-1).authorization,undefined);
  assert.ok(sent.every(r=>r.cookie===undefined));
  assert.doesNotMatch(await readFile(join(projectDir,'projects.json'),'utf8'),/marker|catalog|param|scenario/);
});

test('智能首测：HTTP 与业务值分开核对；错误响应、伪 JSON、跳转和精度丢失不能通过',async t=>{
  const {run,state,sent,preview,login}=await fixture(t);
  const explicit=await preview(sample+'\n| 使用备注 | 未登录时 HTTP 状态码：401 |');
  assert.equal(explicit.plan.smart.status,401);
  const mismatch=await run(explicit.payload);
  assert.equal(mismatch.httpVerdict,'mismatch');
  assert.equal(mismatch.businessVerdict,'matched');
  state.http=401;
  assert.equal((await run(explicit.payload)).httpVerdict,'matched');
  assert.equal((await run()).httpVerdict,'observed');
  assert.equal((await run(login)).businessVerdict,'unverified');
  state.http=200;
  state.body='{"status":401}';
  const wrong=await run();
  assert.equal(wrong.businessVerdict,'mismatch');
  assert.equal(wrong.actual,401);
  state.body='{"status":"response-marker"}';
  assert.equal((await run()).businessVerdict,'mismatch');
  for (const body of ['not JSON','{"status":"401","status":"401"}','{"status":"401","n":1e-1000}',
    '{"status":"401","id":9007199254740993}','{"status":"401","n":0.99999999999999999999}', 'x'.repeat(1048577)]){
    state.body=body;
    assert.equal((await run()).businessVerdict,'unverified');
  }
  state.body='{"status":"401"}';
  for (const type of [null,'text/html','text/plain','application/json; charset=utf-16',['application/json','application/json']]) {
    state.type=type;
    assert.equal((await run()).businessVerdict,'unverified');
  }
  state.type='application/problem+json; charset=utf-8';
  assert.equal((await run()).businessVerdict,'matched');
  for (const status of [302,304,404,500,503]) {
    state.http=status;state.redirect=status===302;
    const report=await run();
    assert.equal(report.actualHttp,status);
    assert.equal(report.businessVerdict,'unverified');
  }
  assert.ok(sent.every(r=>!r.url.includes('never')));
});

test('智能首测：改原文、跨项目、缺/伪确认、危险地址与额外参数、匿名携密全部零请求',async t=>{
  const {post,preview,submit,register,payload,demo,login,sent}=await fixture(t);
  const registered=await register('none','http://192.168.233.54:8282');
  assert.equal((await submit({}, {Origin:'https://example.invalid'})).status,403);
  assert.equal((await submit({}, {'X-MD-Session':'fake'})).status,403);
  for (const change of [
    {planId:'forged'},{documents:[{name:'catalog.md',markdown:sample.replace('param={}','param=demo')}]},
    {authorized:1},{confirmedOrigin:undefined},{confirmedOrigin:demo},{confirmExample:false},{confirmExample:'true'},
    {baseUrl:demo,confirmedOrigin:demo},{projectId:registered},{projectId:undefined},{id:login.id},
    {credential:'credential-marker'},{auth:'none'},{header:'Cookie'},{headers:{}},{variables:{}},{method:'POST'},
    {status:200},{expected:'401'},{query:['demo']},{confirmQuery:true},{query:['demo','extra'],confirmQuery:true},
    ...['token','delete','{}&x=1','%7B%7D','https://example.invalid','{"token":"credential-marker"}','']
      .map(value=>({query:[value],confirmQuery:true})),
    {...login,credential:undefined},{...login,auth:'header',header:'X-Other'},{...login,credential:'bad\nheader'},
    {...login,projectId:undefined,baseUrl:demo,confirmedOrigin:demo}
  ]) {
    const response=await submit(change);
    assert.equal(response.status,400,JSON.stringify(change));
    assert.doesNotMatch(await response.text(),/credential-marker/);
  }
  for (const markdown of [sample.replace('/catalog/check','/catalog/delete'),
    sample.replace('param={}','token=demo'),sample.replace('param={}','param=demo&q=a')]){
    const {payload:unsafe}=await preview(markdown);
    assert.equal((await submit({...unsafe,query:['demo'],confirmQuery:true})).status,400);
  }
  const edited=await preview(sample.replace('param={}','param='));
  assert.equal(edited.plan.smart.canEditQuery,true);
  assert.equal((await submit(edited.payload)).status,400);
  assert.deepEqual(sent,[]);
  const result=await submit({...edited.payload,query:['书本'],confirmQuery:true});
  assert.equal(result.status,200);
  assert.equal(sent[0].url,'/catalog/check?param='+encodeURIComponent('书本'));
  assert.equal((await post('projects/delete',{id:payload.projectId})).status,200);
  assert.equal((await submit()).status,400);
  assert.equal(sent.length,1);
});

test('智能首测与高级测试共用批次锁，取消中止请求且不重试', {timeout:6000},async t=>{
  const {state,sent,submit,run,post,payload}=await fixture(t);
  const arrived=new Promise(resolve=>{state.hang=resolve;});
  const control=new AbortController();
  const pending=submit({}, {}, control.signal).catch(e=>e.name);
  const response=await arrived;
  assert.equal((await submit()).status,409);
  assert.equal((await post('run',{projectId:payload.projectId,baseUrl:payload.baseUrl,authorized:true,
    markdown:'GET /health\n状态码: 200',selection:[0]})).status,409);
  const closed=new Promise(resolve=>response.once('close',resolve));
  control.abort();
  await closed;
  assert.equal(await pending,'AbortError');
  assert.equal(sent.length,1);
  state.hang=()=>{};
  const timeout=await run({timeoutMs:500});
  assert.equal(timeout.httpVerdict,'unavailable');
  assert.equal(timeout.businessVerdict,'unverified');
  assert.equal(sent.length,2);
});

test('文档无状态预期：可按登录要求单独观察一次；无预期不造通过、不输出响应正文',async t=>{
  const {preview,run,submit,login,sent}=await fixture(t);
  const plain=await readFile(new URL('./spec-sample.md',import.meta.url),'utf8');
  for (const requiresLogin of [false,true]) {
    const text=requiresLogin?plain.replace('是否登录 | 否','是否登录 | 是'):plain;
    const {plan,payload}=await preview(text);
    assert.equal(plan.smart.mode,'observe');
    assert.equal(plan.smart.requiresLogin,requiresLogin);
    const observe={...payload,...(requiresLogin?login:{}),id:plan.smart.specId,confirmExample:false};
    const before=sent.length;
    assert.equal((await submit({...observe,confirmExample:true})).status,400);
    assert.equal((await submit({...observe,mode:requiresLogin?'anonymous':'login'})).status,400);
    assert.equal((await submit({...observe,id:'scenario-1'})).status,400);
    assert.equal(sent.length,before);
    const result=await run(observe);
    assert.equal(result.businessVerdict,'unverified');
    assert.equal(result.httpVerdict,'observed');
    assert.equal(result.expected,null);
    assert.equal(result.actual,null);
    assert.equal(result.documented,0);
    assert.equal(sent.length,before+1);
    assert.equal(sent.at(-1).url,'/health?region=local');
    assert.equal(sent.at(-1).authorization,requiresLogin?'Bearer credential-marker':undefined);
  }
});
