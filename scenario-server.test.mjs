import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startServer } from './server.mjs';

const markdown = [
  '# 目录条目状态',
  '| 地址 | 本机模拟 |',
  '|---|---|',
  '| 接口地址 | /catalog/check |',
  '| 请求方式 | HTTP/GET |',
  '| 是否登录 | 是 |',
  '| 入参示例 | url?item=demo |',
  '| 响应参数 | 参数名称 | 参数类型 | 参数说明 |',
  '| status | String | 401=未登录 |',
  '| data | object | 条目 |',
  '| --visibility | integer | 可见性：0=隐藏，1=展示 |',
  '| --starred | int | 收藏状态：0=未收藏，1=已收藏 |',
  '| 响应示例 | {"status":"1","data":{"visibility":1,"starred":0}} |'
].join('\n');
const documents=[{name:'catalog.md',markdown}];
const ids=['anonymous','A','A','B','A','C'];
const row=(n,extra={})=>({id:'scenario-'+n,status:200,confirmed:true,identityId:ids[n-1],
  ...(n===2?{exampleConfirmed:true}:{}),
  ...(n>=3?{prerequisiteId:'scenario-2',prerequisiteConfirmed:true}:{}),query:['query-marker&x'],...extra});
const anonymous={id:'anonymous',alias:'匿名',anonymous:true,tags:[]};
const identity=(id,tags)=>({id,alias:'alias-marker-'+id,credential:'token-marker-'+id,anonymous:false,tags});
const a=identity('A',['data.visibility=0','data.starred=0']);
const b=identity('B',['data.visibility=1','data.starred=0']);
const c=identity('C',['data.visibility=1','data.starred=1']);
const identities=[anonymous,a,b,c];

async function start(t) {
  const sent=[], state={};
  const projectDir=await mkdtemp(join(tmpdir(),'state-coverage-'));
  const target=createServer((req,res)=>{
    const auth=req.headers.authorization || req.headers['x-qa'];
    const id=auth?.at(-1) || 'anonymous';
    sent.push({id,method:req.method,url:req.url,cookie:req.headers.cookie,auth});
    const visibility=id==='A'?0:1, starred=id==='C'?1:0;
    res.writeHead(state.http??200,{'Content-Type':'application/json','Set-Cookie':'session=response-marker',
      ...(state.redirect?{Location:'/not-allowed'}:{})});
    res.end(state.body??JSON.stringify({status:id==='anonymous'?'401':state.code??'1',secret:'response-marker',
      data:{visibility,starred:state.flip && id==='C'?0:starred}}));
  });
  await new Promise(r=>target.listen(0,'127.0.0.1',r));
  const baseUrl='http://127.0.0.1:'+target.address().port;
  const app=await startServer({port:0,projectDir});
  t.after(async()=>{
    await app.close();
    await new Promise(r=>target.close(r));
    await rm(projectDir,{recursive:true,force:true});
  });
  const {secret,demo}=await (await fetch(app.url+'/api/config')).json();
  const post=(suffix,data,headers={})=>fetch(app.url+'/api/'+suffix,{method:'POST',headers:{
    'Content-Type':'application/json','X-MD-Session':secret,Origin:app.url,...headers},body:JSON.stringify(data)});
  const register=async(auth='bearer')=>{
    const res=await post('projects',{name:'合成项目 '+auth,auth,...(auth==='header'?{header:'X-QA'}:{}),
      baseUrl,authorized:true,confirmedOrigin:baseUrl});
    return (await res.json()).projects.at(-1).id;
  };
  const projectId=await register();
  const preview=await (await post('scenarios/parse',{documents})).json();
  assert.deepEqual(preview.issues,[]);
  assert.equal(preview.scenarios.length,6);
  assert.equal(preview.scenarios[0].field.expected,'401');
  assert.equal(preview.scenarios[0].status,null);
  assert.deepEqual(preview.cases,[]);
  assert.deepEqual(sent,[]);
  const payload={baseUrl,projectId,auth:'bearer',documents,planId:preview.planId,identities,authorized:true,
    scenarios:[1,2,3,4,5,6].map(n=>row(n))};
  const submit=(options={},headers)=>post('scenarios/run',{...payload,...options},headers);
  async function run(options) {
    const res=await submit(options);
    const text=await res.text();
    assert.equal(res.status,200,text);
    assert.doesNotMatch(text,/token-marker|query-marker|response-marker|alias-marker|catalog\.md/);
    const frames=text.trim().split('\n').map(x=>JSON.parse(x));
    const summary=frames.pop().data;
    assert.equal(summary.total,frames.length);
    return {summary,results:Object.fromEntries(frames.map(({data:r})=>[r.scenarioId,r]))};
  }
  return {app,register,state,post,submit,run,sent,payload,projectDir,demo};
}

test('独立身份 A/B/C 和匿名：6 点 4 次只读请求，匿名不留 Cookie；缺 C 明确标记未测',async t=>{
  const {run,sent,projectDir}=await start(t);
  const {summary,results}=await run();
  assert.deepEqual(summary,{documented:6,total:6,passed:6,failed:0,blocked:0,error:0,untested:0,untestedIds:[],requests:4,manual:0});
  assert.deepEqual(sent.map(r=>r.id),['anonymous','A','B','C']);
  for (const req of sent) {
    assert.equal(req.auth,req.id==='anonymous'?undefined:'Bearer token-marker-'+req.id);
    assert.equal(req.cookie,undefined);
    assert.equal(req.url,'/catalog/check?item=query-marker%26x');
    assert.equal(req.method,'GET');
  }
  assert.equal(results['scenario-1'].httpStatus,200);
  assert.equal(results['scenario-1'].checks.at(-1).actual,'401');
  assert.equal(results['scenario-3'].requestIndex,results['scenario-5'].requestIndex);
  assert.equal(results['scenario-2'].sourceLine,13);
  const partial=await run({readyOnly:true,identities:[anonymous,a,b],scenarios:[1,2,3,4,5].map(n=>row(n))});
  assert.equal(partial.summary.requests,3);
  assert.equal(partial.summary.passed,5);
  assert.deepEqual(partial.summary.untestedIds,['scenario-6']);
  assert.equal(sent.length,7);
  assert.doesNotMatch(await readFile(join(projectDir,'projects.json'),'utf8'),/marker|catalog|visibility|starred/);
});

test('错误标志定位到原文行，单项只复测对应身份；后续匿名不复用任何凭据',async t=>{
  const {run,sent,state,register}=await start(t);
  state.flip=true;
  const failed=await run();
  assert.equal(failed.summary.passed,5);
  assert.equal(failed.summary.failed,1);
  const problem=failed.results['scenario-6'];
  assert.equal(problem.sourceLine,12);
  assert.equal(problem.checks.at(-1).expected,1);
  assert.equal(problem.checks.at(-1).actual,0);
  assert.match(problem.evidenceSvg,/断言失败/);
  state.flip=false;
  const retry=await run({readyOnly:true,identities:[c],scenarios:[row(6)]});
  assert.equal(retry.summary.requests,1);
  assert.equal(retry.summary.untested,5);
  assert.equal(retry.summary.passed,1);
  assert.deepEqual(sent.map(s=>s.id),['anonymous','A','B','C','C']);
  const projectId=await register('header');
  const custom=await run({readyOnly:true,projectId,auth:'header',header:'X-QA',identities:[b],scenarios:[row(4)]});
  assert.equal(custom.summary.passed,1);
  assert.equal(sent.at(-1).auth,b.credential);
  const anon={readyOnly:true,projectId,auth:undefined,identities:[anonymous],scenarios:[row(1)]};
  state.http=401;
  const mismatch=await run(anon);
  assert.equal(mismatch.summary.failed,1);
  assert.equal(mismatch.results['scenario-1'].prerequisiteFailed,true);
  assert.equal((await run({...anon,scenarios:[row(1,{status:401})]})).summary.passed,1);
  assert.ok(sent.slice(-2).every(req=>req.cookie===undefined && req.auth===undefined));
  state.body='{"status":401}';
  assert.equal((await run({...anon,scenarios:[row(1,{status:401})]})).summary.failed,1);
});

test('实名请求各自守卫业务登录，前置不成立不能通过；每个身份都须精确命中已确认的成功业务码',async t=>{
  const {run,state}=await start(t);
  state.code='9';
  const mixed=await run();
  assert.equal(mixed.results['scenario-2'].status,'failed');
  assert.equal(mixed.results['scenario-3'].status,'blocked');
  assert.equal(mixed.results['scenario-5'].status,'blocked');
  assert.equal(mixed.results['scenario-4'].status,'blocked');
  assert.equal(mixed.results['scenario-6'].status,'blocked');
  const retry={readyOnly:true,identities:[a],scenarios:[row(3,{prerequisiteId:'scenario-2',prerequisiteConfirmed:true})]};
  assert.equal((await run(retry)).summary.blocked,1);
  const subset={readyOnly:true,identities:[c],scenarios:[row(6)]};
  for(const code of ['',' ','1 ','401','403','500','999']){
    state.code=code;
    assert.equal((await run(subset)).summary.blocked,1);
  }
  for(const body of ['{"status":"401","data":{"starred":1}}','{"status":1,"data":{"starred":1}}',
    '{"data":{"starred":1}}','{"status":"1","data":{"starred":"1"}}','{"status":"1","data":{}}',
    '{"status":"1","data":{"starred":0.99999999999999999}}',
    '{"status":"1","status":"401","data":{"starred":1}}','{"status":"1","data":{"starred":1},"id":9007199254740993}']){
    state.body=body;
    assert.equal((await run(subset)).summary.passed,0);
  }
  state.body='{"status":"1","data":{"visibility":1e-1000}}';
  assert.equal((await run(retry)).summary.passed,0);
  state.body='{"status":"1","data":{"starred":1.0e0},"text":"1e-1000"}';
  assert.equal((await run(subset)).summary.passed,1);
  state.http=302; state.redirect=true;
  assert.equal((await run(subset)).summary.blocked,1);
});

test('状态执行预检整批零请求：授权、原文、凭据、身份、状态标签和确认均不可替换或省略',async t=>{
  const {submit,sent,demo,payload,post}=await start(t);
  assert.equal((await submit({}, {Origin:'https://example.invalid'})).status,403);
  assert.equal((await submit({}, {'X-MD-Session':'fake'})).status,403);
  const invalidRow=mods=>[...payload.scenarios.slice(0,5),row(6,mods)];
  const invalidId=mods=>[anonymous,a,b,{...c,...mods}];
  for(const change of [
    {documents:[{name:'catalog.md',markdown:markdown.replace('/catalog/check','/changed')}]},{planId:'wrong'},
    {baseUrl:demo},{projectId:'unknown'},{authorized:false},{authorized:'true'},{allowWrite:true},{variables:{}},
    {auth:'header',header:'X-Other'},{auth:'bearer',header:'X-Other'},{identities:[anonymous,a,b]},
    {identities:[{...anonymous,credential:'token-marker'},a,b,c]},
    ...[{alias:a.alias},{id:a.id},{credential:a.credential},{credential:'secret\n'},{credential:''},
      {tags:['data.starred=1','data.starred=0']},{tags:['invented']},{tags:[]}].map(x=>({identities:invalidId(x)})),
    {scenarios:payload.scenarios.slice(0,5),identities:[anonymous,a,b]},
    {scenarios:[row(2,{exampleConfirmed:false})],identities:[a],readyOnly:true},
    {scenarios:[row(1,{identityId:'A'})],identities:[a],readyOnly:true},
    {scenarios:[row(3),row(3)],identities:[a],readyOnly:true},
    ...[{status:null},{status:401},{status:500},{confirmed:false},{method:'POST'},{expected:0},
      {prerequisiteId:undefined},{prerequisiteConfirmed:false},{prerequisiteConfirmed:undefined},
      {prerequisiteId:'scenario-1',prerequisiteConfirmed:true},
      {identityId:'A'},{query:[]},{query:['界'.repeat(1200)]}].map(x=>({scenarios:invalidRow(x)}))
  ]){
    const response=await submit(change);
    assert.equal(response.status,400,JSON.stringify(change));
    assert.doesNotMatch(await response.text(),/token-marker|query-marker|alias-marker/);
  }
  assert.equal((await post('projects/delete',{id:payload.projectId})).status,200);
  assert.equal((await submit()).status,400);
  assert.deepEqual(sent,[]);
});
