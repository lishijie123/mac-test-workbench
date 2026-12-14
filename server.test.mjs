import { createServer } from 'node:http';
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startServer, renderEvidence } from './server.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('本机 UI 接口：文档预览、同源与授权、并发、写入、断言失败', async () => {
const {url,close}=await startServer({port:0});
try{
 const home=await fetch(url+'/advanced'), html=await home.text();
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


const sampleSpec=await readFile(new URL('./spec-sample.md',import.meta.url),'utf8');
const doc=(name,path,login=true)=>({name,markdown:sampleSpec.replace('/health',path)
  .replace('是否登录 | 否','是否登录 | '+(login?'是':'否'))});

async function projectClient(t) {
  const parent=await mkdtemp(join(tmpdir(),'project-config-'));
  const projectDir=join(parent,'store'), sent=[];
  const target=createServer((req,res)=>{
    sent.push([req.method,req.url,req.headers.authorization,req.headers['x-session']]);
    if (req.url.startsWith('/redirect')) return res.writeHead(302,{Location:'/not-allowed'}).end();
    res.writeHead(200,{'Content-Type':'application/json'}).end('{"ok":true}');
  });
  await new Promise(resolve=>target.listen(0,'127.0.0.1',resolve));
  const baseUrl='http://127.0.0.1:'+target.address().port;
  const project={name:'测试项目 1',baseUrl,confirmedOrigin:baseUrl,authorized:true,auth:'bearer'};
  let app;
  t.after(async()=>{
    await app?.close();
    await new Promise(r=>target.close(r));
    await rm(parent,{recursive:true,force:true});
  });
  async function connect(targets=[]) {
    await app?.close();
    app=await startServer({port:0,projectDir,targets});
    const url=app.url;
    const config=()=>fetch(url+'/api/config').then(r=>r.json());
    const {secret,demo}=await config();
    const post=(path,data,extra={})=>fetch(url+'/api/'+path,{method:'POST',headers:{
      'Content-Type':'application/json','X-MD-Session':secret,Origin:url,...extra},body:JSON.stringify(data)});
    const save=async p=>{
      const response=await post('projects',p);
      assert.equal(response.status,200);
      return (await response.json()).projects.at(-1);
    };
    return {url,config,post,save,demo};
  }
  return {connect,projectDir,file:join(projectDir,'projects.json'),parent,baseUrl,sent,project};
}

async function readBatch(response) {
  const text=await response.text();
  assert.equal(response.status,200,text);
  assert.doesNotMatch(text,/private-marker|local-only-key|second-secret/);
  return text.trim().split('\n').map(line=>JSON.parse(line).data);
}

test('项目只保存非敏感配置：精确授权、同源、跨重启、删除与重建后旧 ID 不可用',async t=>{
  const {connect,baseUrl,project,projectDir,file,sent}=await projectClient(t);
  const {url,config,post,save,demo}=await connect();
  assert.deepEqual((await config()).projects,[]);
  assert.equal((await fetch(url+'/api/config',{headers:{'Sec-Fetch-Site':'same-site'}})).status,403);
  for(const headers of [{Origin:'http://localhost'},{'X-MD-Session':'bad'},{'Sec-Fetch-Site':'cross-site'}])
    assert.equal((await post('projects',project,headers)).status,403);
  for(const address of [url,demo,baseUrl+'/',baseUrl+'?id=1',baseUrl+'/path',baseUrl+'#fragment',
    'http://127.1','http://localhost:0','http://insecure.invalid','https://user:pw@qa.invalid','file:///tmp/x',
    'https://%71a.invalid','https://169.254.169.254','https://[::]']){
    assert.equal((await post('projects',{...project,baseUrl:address,confirmedOrigin:address})).status,400,address);
  }
  for(const invalid of [{authorized:'true'},{confirmedOrigin:demo},{token:'private-marker'},
    {markdown:sampleSpec},{variables:{}},{name:'<script>'},{auth:'basic'},{header:'X-A'},
    {auth:'header',header:'Connection'},{auth:'header',header:'X-Forwarded-For'}]){
    assert.equal((await post('projects',{...project,...invalid})).status,400);
  }
  assert.deepEqual((await config()).projects,[]);
  const saved=await save(project);
  assert.deepEqual(saved,{name:project.name,baseUrl,auth:'bearer',id:saved.id});
  assert.equal((await post('projects',project)).status,400);
  assert.equal((await lstat(projectDir)).mode&0o777,0o700);
  assert.equal((await lstat(file)).mode&0o777,0o600);
  assert.deepEqual(await readdir(projectDir),['projects.json']);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),[saved]);
  const fresh=await connect([baseUrl]);
  assert.deepEqual((await fresh.config()).projects,[saved]);
  const id=saved.id;
  assert.equal((await fresh.post('projects/delete',{id})).status,200);
  assert.deepEqual((await fresh.config()).projects,[]);
  const nextId=(await fresh.save(project)).id;
  assert.notEqual(nextId,id);
  const run={projectId:id,baseUrl,authorized:true,markdown:'GET /health\n状态码: 200',selection:[0]};
  assert.equal((await fresh.post('run',run)).status,400);
  assert.equal((await fresh.post('run',{...run,projectId:nextId,auth:'none'})).status,400);
  assert.deepEqual(sent,[]);
  const results=await readBatch(await fresh.post('run',{...run,projectId:nextId}));
  assert.equal(results.at(-1).passed,1);
});

test('配置目录、文件链接或权限不安全时禁止读取与覆盖，不阻止演示',async t=>{
  const {connect,projectDir,parent,file,project}=await projectClient(t);
  const {config,post,save,demo}=await connect();
  await save(project);
  const locked=async()=>{
    const c=await config();
    assert.ok(c.projectError);
    assert.deepEqual(c.projects,[]);
    assert.equal((await post('projects',{...project,name:'另一个项目'})).status,400);
  };
  await chmod(file,0o644);
  await locked();
  const other=join(parent,'other');
  await writeFile(other,'[]',{mode:0o600});
  await rm(file);
  await symlink(other,file);
  await locked();
  assert.equal(await readFile(other,'utf8'),'[]');
  await rm(projectDir,{recursive:true});
  await symlink(parent,projectDir);
  await locked();
  assert.equal((await readBatch(await post('run',{baseUrl:demo,authorized:true,selection:[0],
    markdown:'GET /health\n状态码: 200'}))).at(-1).passed,1);
});

test('批量 GET 原文复核：错项目、凭据、重复规则、结构歧义和末项参数错误均零请求',async t=>{
  const {connect,baseUrl,project,sent,file}=await projectClient(t);
  const {config,post,save,demo}=await connect();
  const documents=[doc('一.md','/first'),doc('二.md','/second')];
  const preview=await (await post('parse',{documents})).json();
  assert.equal(preview.specs.length,2);
  assert.deepEqual(preview.cases,[]);
  assert.deepEqual((await config()).projects,[]);
  const batchOptions=preview.specs.map(({id,suggestions})=>({id,status:200,checks:suggestions,auth:'bearer'}));
  const variables={spec1Query0:'a&b',spec1Credential:'private-marker',spec2Query0:'local-only-key',spec2Credential:'second-secret'};
  const vars=changes=>({variablesJson:JSON.stringify({...variables,...changes})});
  const projectId=(await save(project)).id;
  const run={documents,batchOptions,baseUrl,projectId,authorized:true,...vars({})};
  const [a,b]=batchOptions;
  for (const bad of [
    {authorized:false},{baseUrl:demo},{projectId:'missing'},{projectId:undefined},{selection:[0]},{allowWrite:true},
    {project},{cases:[{method:'GET',path:'/not-allowed'}]},{batchOptions:undefined},{batchOptions:[]},
    {batchOptions:[a,a]},{batchOptions:[b,a]},{batchOptions:[a,{...b,auth:'header',header:'X-Test'}]},
    {batchOptions:[a,{...b,checks:[]}]},{batchOptions:[a],readyOnly:'true'},{batchOptions:[a]},
    {batchOptions:[a],readyOnly:true}, // 未选中项不得附带变量
    {documents:[documents[0],doc('二.md','//invalid')]},
    {documents:[documents[0],{...documents[1],markdown:documents[1].markdown+'\n断言 ok=false'}],batchOptions:[a],readyOnly:true},
    vars({spec2Credential:undefined}),vars({spec2Credential:'bad\nheader'}),vars({spec2Credential:'中文'}),
    vars({spec2Query0:'中文'.repeat(600)}),vars({spec2Query0:'\ud800'}),vars({spec2Query0:' '}),
    {variablesJson:'{"key":1,"key":2}'},{variablesJson:'{"key":9007199254740993}'}
  ]){
    const response=await post('run',{...run,...bad});
    assert.equal(response.status,400,Object.keys(bad).join(','));
    assert.doesNotMatch(await response.text(),/private-marker|second-secret/);
  }
  assert.deepEqual(sent,[]);
  const [one,two,summary]=await readBatch(await post('run',run));
  assert.deepEqual(sent,[['GET','/first?region=a%26b','Bearer private-marker',undefined],
    ['GET','/second?region=local-only-key','Bearer second-secret',undefined]]);
  assert.deepEqual([one.specId,two.specId],['spec-1','spec-2']);
  assert.deepEqual(two.fieldSummary,{documented:1,selected:1,executed:1,equality:0});
  assert.match(two.evidenceSvg,/未验证业务值/);
  assert.deepEqual(summary,{total:2,passed:2,failed:0,blocked:0,error:0,documented:2,untested:0,untestedIds:[]});
  assert.doesNotMatch(await readFile(file,'utf8'),/private-marker|local-only-key|second-secret|\.md|health|\/second/);
  assert.equal((await post('run',{...run,variablesJson:'{}'})).status,400);
  assert.equal(sent.length,2);
});

test('多表明确只执行第 2、3 项：原编号、源文件行、业务失败与重定向拦截保持可区分',async t=>{
  const {connect,baseUrl,project,sent}=await projectClient(t);
  const {post,save}=await connect();
  const documents=[doc('一.md','/skip'),doc('二.md','/second')];
  documents[1].markdown+='\n'+doc('二.md','/redirect',false).markdown;
  const {specs}=await (await post('parse',{documents})).json();
  const [,b,c]=specs;
  const batchOptions=[
    {id:b.id,status:200,checks:[{...b.suggestions[0],kind:'equals',value:'false'}],auth:'header',header:'X-Session'},
    {id:c.id,status:200,checks:c.suggestions}
  ];
  const projectId=(await save({...project,auth:'header',header:'X-Session'})).id;
  const payload={documents,batchOptions,baseUrl,projectId,authorized:true,
    variablesJson:JSON.stringify({spec2Credential:'second-secret',spec2Query0:'xy',spec3Query0:'ab'})};
  assert.equal((await post('run',payload)).status,400);
  assert.deepEqual(sent,[]);
  const [fail,block,summary]=await readBatch(await post('run',{...payload,readyOnly:true}));
  assert.deepEqual(sent,[['GET','/second?region=xy',undefined,'second-secret'],['GET','/redirect?region=ab',undefined,undefined]]);
  assert.equal(fail.status,'failed');
  assert.equal(fail.specId,'spec-2');
  assert.equal(fail.sourceIndex,1);
  assert.equal(fail.fieldSummary.equality,1);
  assert.match(fail.evidenceSvg,/用例 #2/);
  assert.equal(block.status,'blocked');
  assert.equal(block.sourceLine,c.line);
  assert.ok(block.sourceLine>fail.sourceLine);
  assert.equal(block.fieldSummary.executed,0);
  assert.match(block.evidenceSvg,/用例 #3/);
  assert.deepEqual(summary,{total:2,passed:0,failed:1,blocked:1,error:0,documented:3,untested:1,untestedIds:['spec-1']});
});

test('内网 HTTP 项目只登记规范的 RFC 1918 地址：精确授权、明文风险确认和重启复核',async t=>{
  // 仅在回环控制台登记合成地址，不执行接口，不向任何内网地址发包。
  const {connect,project,file,sent}=await projectClient(t);
  const {post,save,config}=await connect();
  const input=baseUrl=>({...project,baseUrl,confirmedOrigin:baseUrl,allowPrivateHttp:true});
  const first=input('http://10.241.72.43:8234');
  for (const invalid of [{authorized:false},{confirmedOrigin:'http://10.241.72.43:8235'},
    {allowPrivateHttp:undefined},{allowPrivateHttp:false},{allowPrivateHttp:'true'},{allowPrivateHttp:1},
    {token:'private-marker'}]) {
    assert.equal((await post('projects',{...first,...invalid})).status,400);
  }
  for (const host of ['192.0.2.4','198.51.100.8','203.0.113.7','169.254.1.2','172.15.255.255','172.32.0.1',
    '192.167.255.255','192.169.0.1','qa.invalid','10.1.2.3.example.invalid','10.2','10.1.2.03',
    '167772161','0x0a000001','%31%30.1.2.3','[::ffff:10.1.2.3]','10.1.2.3.','user:pw@10.1.2.3',
    '10.1.2.3:0','10.1.2.3:70000','10.1.2.3/path','10.1.2.3?q=1','10.1.2.3#frag']) {
    assert.equal((await post('projects',input('http://'+host))).status,400,host);
  }
  assert.deepEqual((await config()).projects,[]);
  const list=[];
  for (const host of ['10.241.72.43:8234','172.16.0.8','172.31.254.17:8100','192.168.233.54']) {
    const saved=await save({...input('http://'+host),name:'内网样例 '+list.length});
    assert.equal(saved.allowPrivateHttp,true);
    assert.equal(saved.baseUrl,'http://'+host);
    list.push(saved);
  }
  const fresh=await connect();
  assert.deepEqual((await fresh.config()).projects,list);
  delete list[0].allowPrivateHttp;
  await writeFile(file,JSON.stringify(list));
  const after=await fresh.config();
  assert.ok(after.projectError);
  assert.deepEqual(after.projects,[]);
  assert.deepEqual(sent,[]);
});
