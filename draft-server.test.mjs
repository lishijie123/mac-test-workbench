// 仅使用合成文档；即使客户端伪造了旧计划，接收服务也不应收到任何请求。
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startServer } from './server.mjs';

const a={name:'private-filename-a.md',markdown:[
  '| **地址** | 测试环境：<https://lab.invalid/catalog/mark> 正式环境：<https://live.invalid/catalog/mark> |',
  '| --- | --- |','| **接口说明** | private-summary |','| **后端对接人** | private-contact |',
  '| **请求方式** | HTTP/POST |','| **是否登录** | 是 |',
  '| **请求参数** | 参数名称 | 参数类型 | 参数说明 |','| <br> | entryKey | <br> | <br> |',
  '| <br> | 入参规范 | [公共规范](https://help.invalid/guide) |',
  '| **响应参数** | 参数名称 | 参数类型 |','| resultCode | String |'
].join('\n')};
const b={name:'private-filename-b.md',markdown:[
  '| **地址** | 测试环境：<https://lab.invalid/catalog/list> 正式环境：<https://live.invalid/catalog/list> |',
  '| --- | --- |','| **请求方式** | HTTP/GET |','| **是否登录** | 否 |',
  '| **请求头部** | 参数名称 | 参数类型 | 参数说明 |','| <br> | X-Method | Integer | 加密类型固定为2 |',
  '| **请求参数** | 参数名称 | 参数类型 | 参数说明 |','| <br> | pack | String | 加密标识，必填 |',
  '| **入参规范** | [签名规范](https://help.invalid/guide) |',
  '| **入参示例** | {"pack":"private-request","token":"private-token"} |',
  '| **响应参数** | 参数名称 | 参数类型 | 参数说明 |','| <br> | resultCode | String | 返回状态 |',
  '| <br> | record | Object | 记录 |','| <br> | ..........refId | Integer | 目录编号 |',
  '| **响应示例** | {"resultCode":"private-response","record":{"refId":321456}} |'
].join('\n')};
const sealed=/private-|\.invalid|321456|planId|Bearer |confirmedOrigin|baseUrl|credential/;

async function setup(t){
  const sent=[];
  const target=createServer((req,res)=>{sent.push(req.method);res.end('{}');});
  await new Promise(resolve=>target.listen(0,'127.0.0.1',resolve));
  const baseUrl='http://127.0.0.1:'+target.address().port;
  const projectDir=await mkdtemp(join(tmpdir(),'draft-preview-'));
  const app=await startServer({port:0,targets:[baseUrl],projectDir});
  t.after(async()=>{
    await app.close();
    await new Promise(resolve=>target.close(resolve));
    await rm(projectDir,{recursive:true,force:true});
    assert.deepEqual(sent,[]);
  });
  const {secret,guidedDemo}=await (await fetch(app.url+'/api/config')).json();
  const post=(path,body,headers={})=>fetch(app.url+'/api/'+path,{method:'POST',headers:{
    Origin:app.url,'Content-Type':'application/json','X-MD-Session':secret,...headers},
    body:typeof body==='string'?body:JSON.stringify(body)});
  return {app,baseUrl,post,secret,guidedDemo,projectDir};
}

test('离线草稿：只投影字段和原文行，隐藏地址、文件名、联系人、请求响应值；不签发计划、不存盘',async t=>{
  const {post,projectDir}=await setup(t);
  for (const doc of [a,b]) {
    const response=await post('draft/parse',{documents:[doc]});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const text=await response.text();
    assert.doesNotMatch(text,sealed);
    const plan=JSON.parse(text);
    assert.equal(plan.format,'draft-plan');
    assert.deepEqual(plan.cases,[]);
    assert.equal(plan.displayOnly,true);
    assert.equal(plan.executable,false);
    assert.equal(plan.drafts.length,1);
    const [draft]=plan.drafts;
    assert.equal(draft.displayOnly,true);
    assert.equal(draft.executable,false);
    assert.equal(draft.method,doc===a?'POST':'GET');
    assert.ok(draft.riskCodes.includes(doc===a?'write':'encrypted'));
    assert.ok(draft.fields.some(f=>f.name==='resultCode' && f.line>0));
    if(doc===b)assert.ok(draft.headers.some(h=>h.rules.some(r=>r.kind==='fixed' && r.value===2)));
    assert.ok(draft.candidates.length);
  }
  assert.deepEqual(await readdir(projectDir),[]);
});

test('异常列名、缺失字段名与跨行联系人不能变成字段或候选项，页码只是候选值',async t=>{
  const {post}=await setup(t);
  const fixture=b.markdown;
  for (const markdown of [
    fixture.replace('请求头部** | 参数名称 | 参数类型 | 参数说明','请求头部** | 参数示例 | 参数类型 | 参数名称')
      .replace('X-Method | Integer | 加密类型固定为2','TEMP_TOKEN_1742 | String | X-Token'),
    fixture.replace('| **请求参数**','| **后端对接人** | |\n| <br> | 合成联络甲 |\n| **请求参数**'),
    fixture.replace('X-Method | Integer | 加密类型固定为2','<br> | <br> | TEMP_TOKEN_1742'),
    fixture.replace('X-Method | Integer | 加密类型固定为2','<br> | String | 占位说明')
  ]) {
    const res=await post('draft/parse',{documents:[{...b,markdown}]});
    assert.equal(res.status,200);
    const text=await res.text();
    assert.doesNotMatch(text,sealed);
    assert.doesNotMatch(text,/TEMP_TOKEN_1742|合成联络甲|"name":"String"/);
  }
  const markdown=fixture.replace('请求参数** | 参数名称 | 参数类型 | 参数说明 |',
    '请求参数** | 参数名称 | 参数类型 | 参数说明 | 默认值 |\n| <br> | pageSize | int | 每页数量 | 15 |');
  const res=await post('draft/parse',{documents:[{...b,markdown}]});
  const [draft]=(await res.json()).drafts;
  assert.equal(draft.inputs.find(i=>i.name==='pageSize').defaultCandidate,15);
  assert.equal(draft.executable,false);
});

test('Cookie、公共规范和翻页依赖只生成风险与候选；混合预览不暴露会话和样例',async t=>{
  const {post,projectDir}=await setup(t);
  const cookie={name:'private-cookie.md',markdown:[
    '| **地址** | https://lab.invalid/catalog/query |','|---|---|',
    '| **请求方式** | HTTP/GET |','| **是否登录** | 是 |',
    '| **入参规范** | [公共规范](https://help.invalid/guide) |',
    '| **请求示例** | Headers:Content-Type:application/json<br>Cookie:sample_session=private-cookie |',
    '| **响应参数** | 参数名称 | 参数类型 | 参数说明 |','| title | String | 标题 |',
    '| **响应示例** | {"title":"private-response"} |'
  ].join('\n')};
  const pages={name:'private-pages.md',markdown:[
    '| **地址** | https://lab.invalid/catalog/list |','|---|---|',
    '| **请求方式** | HTTP/GET |','| **是否登录** | 否 |',
    '| **请求参数** | 参数名称 | 参数类型 | 参数说明 | 默认值 |',
    '| <br> | page | int | 当前页 | 1 |','| <br> | cursor | String | 后续请求携带首次返回时间 | private-cursor |',
    '| **响应参数** | 参数名称 | 参数类型 | 参数说明 |',
    '| <br> | phase | Integer | 状态：0=未开始，1=开始 |'
  ].join('\n')};
  const response=await post('draft/parse',{documents:[cookie,pages]});
  assert.equal(response.status,200);
  const text=await response.text();
  assert.doesNotMatch(text,sealed);
  assert.doesNotMatch(text,/sample_session/);
  const {drafts}=JSON.parse(text);
  assert.equal(drafts.length,2);
  assert.ok(drafts[0].riskCodes.includes('cookie'));
  assert.ok(drafts[0].riskCodes.includes('common'));
  assert.ok(drafts[1].riskCodes.includes('dependency'));
  assert.ok(drafts[1].candidates.some(c=>c.kind==='dependency'));
  assert.ok(drafts[1].candidates.some(c=>c.kind==='state' && c.origin==='manual'));
  assert.equal(drafts[1].inputs.find(i=>i.name==='cursor').defaultCandidate,null);
  assert.deepEqual(await readdir(projectDir),[]);
});

test('离线预览只接受本机同源会话和有限原文；无执行路径，无额外配置或外来指令',async t=>{
  const {app,post}=await setup(t);
  const docs={documents:[b]};
  assert.equal((await fetch(app.url+'/api/draft/parse')).status,404);
  assert.equal((await post('draft/run',docs)).status,404);
  for(const headers of [{Origin:'null'},{Origin:'https://other.invalid'},{'X-MD-Session':'bad'},
      {'Content-Type':'text/plain'},{'Sec-Fetch-Site':'cross-site'}])
    assert.equal((await post('draft/parse',docs,headers)).status,403);
  for(const body of [{},{documents:[]},{documents:Array(51).fill(a)},{documents:[null]},
    {documents:[{...a,extra:true}]},{documents:[{...a,name:'../private-file'}]},
    {documents:[{...a,markdown:' '.repeat(512*1024)+'x'}]},
    '{"documents":[],"documents":[]}',...['authorized','baseUrl','credentials','planId','projectId','cases',
      'executable','target','allowWrite','variables','headers','drafts'].map(key=>({...docs,[key]:'private-marker'}))]){
    const res=await post('draft/parse',body);
    assert.equal(res.status,400);
    assert.doesNotMatch(await res.text(),sealed);
  }
});

test('POST、签名和加密规格不能借旧预览或执行入口发包；即使仿造精确摘要或整批夹带也被拦截',async t=>{
  const {post,secret,guidedDemo,baseUrl}=await setup(t);
  const normal=guidedDemo.documents[0];
  const signed={...normal,markdown:normal.markdown+'\n| 使用备注 | 参数需要签名 |'};
  const encrypted={...normal,markdown:normal.markdown+'\n| 接口说明 | 入参使用加密协议 |'};
  const cookie={...normal,markdown:normal.markdown+'\n| 使用备注 | Cookie 来自测试账号 |'};
  const dependent={...normal,markdown:normal.markdown+'\n| 使用备注 | 首次响应给出时间，后续请求带上 |'};
  const auth={baseUrl,authorized:true},common={...auth,confirmedOrigin:baseUrl};
  const {projects}=await (await post('projects',{...common,name:'回环项目',auth:'bearer'})).json();
  const projectId=projects[0].id;
  for (const documents of [[a],[b],[signed],[encrypted],[cookie],[dependent],[normal,signed]]) {
    for(const path of ['smart/parse','scenarios/parse','parse']){
      const response=await post(path,{documents});
      assert.equal(response.status,200);
      const text=await response.text();
      assert.doesNotMatch(text,sealed);
      const plan=JSON.parse(text);
      assert.equal(plan.format,'draft-only');
      assert.equal(plan.smart.ready,false);
      assert.deepEqual(plan.cases,[]);
    }
    const sign=prefix=>createHmac('sha256',secret).update(prefix).update(JSON.stringify(documents)).digest('hex');
    const selected={...auth,documents,readyOnly:true};
    const states={...selected,planId:sign(''),identities:[{id:'anonymous',alias:'匿名',anonymous:true,tags:[]}],
      scenarios:[{id:'scenario-1',identityId:'anonymous',confirmed:true,status:200,query:['demo']}]};
    const options={status:200,auth:'bearer',checks:[{line:9,path:'status',kind:'type'}]};
    const attempts=[
      ['run',{...auth,markdown:documents.at(-1).markdown,specOptions:options,selection:[0],
        variables:{specQuery0:'demo',specCredential:'private-marker'},allowWrite:true}],
      ['run',{...selected,batchOptions:[{id:'spec-1',...options}],
        variables:{spec1Query0:'demo',spec1Credential:'private-marker'}}],
      ['smart/run',{...common,documents,projectId,planId:sign('smart:'),id:'scenario-1',mode:'anonymous',confirmExample:true}],
      ['scenarios/run',states],
      ['guided/run',{...selected,...common,projectId,planId:sign('smart:'),auth:'bearer',
        identities:[{id:'A',alias:'A',anonymous:false,tags:[],credential:'private-marker'}],
        scenarios:[{id:'scenario-2',identityId:'A',confirmed:true,exampleConfirmed:true,status:null,query:['demo']}]}]
    ];
    for(const [path,body] of attempts){
      const response=await post(path,body);
      assert.equal(response.status,400);
      const text=await response.text();
      assert.match(text,/离线草稿/);
      assert.doesNotMatch(text,sealed);
    }
  }
  const markdown='## 检查\n- 请求：GET /probe\n- 预期状态码：200';
  for(const change of [{drafts:[{}]},{draftId:'draft-1'},{displayOnly:false},{cases:[]},{executable:true},{planId:'forged'},{format:'draft-plan'}])
    assert.equal((await post('run',{...auth,markdown,selection:[0],...change})).status,400);
});
