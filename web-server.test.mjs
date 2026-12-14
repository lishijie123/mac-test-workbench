import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { writeFile, symlink, access } from 'node:fs/promises';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { startWebServer } from './web-server.mjs';

async function client(t,options={}) {
  const app=await startWebServer({port:0,...options});
  t.after(()=>app.close());
  const {url}=app;
  const {secret,demo:baseUrl,sample:markdown,targets}=await (await fetch(url+'/api/config')).json();
  const post=(endpoint,body,headers={},signal)=>fetch(url+'/api/'+endpoint,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:url,'X-Web-Session':secret,...headers},
    body:typeof body==='string'?body:JSON.stringify(body),signal
  });
  const run={baseUrl,markdown,selection:[0],authorized:true,allowAction:true};
  return {url,post,run,targets};
}
async function frames(response){
  assert.equal(response.status,200);
  return (await response.text()).trim().split('\n').map(JSON.parse);
}
function get(url,headers) {
  return new Promise((resolve,reject)=>{
    request(url,{headers},r=>{r.resume();r.on('end',()=>resolve(r.statusCode));}).on('error',reject).end();
  });
}
test('统一首页导航可以打开 Web；异源请求、嵌入和未授权操作被拦截',async t=>{
  const {url,post,run,targets}=await client(t,{targets:['https://qa.example.com/','https://qa.example.com']});
  assert.deepEqual(targets,['https://qa.example.com']);
  const nav={'Sec-Fetch-Site':'same-site','Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document'};
  assert.equal(await get(url,nav),200);
  assert.equal(await get(url+'/api/config',nav),403);
  assert.equal(await get(url,{...nav,'Sec-Fetch-Dest':'iframe'}),403);
  assert.equal(await get(url,{...nav,'Sec-Fetch-Site':'cross-site'}),403);
  assert.equal(await get(url,{host:'example.com'}),403);
  const home=await fetch(url);
  const html=await home.text();
  assert(!html.includes('APP_NONCE'));
  assert.match(home.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  new Script(html.match(/<script[^>]*>([\s\S]+?)<\/script>/)[1]);
  const ids=[...html.matchAll(/id="([^"]+)"/g)].map(x=>x[1]);
  for(const [,id] of html.matchAll(/\$\('([^']+)'\)/g)) assert(ids.includes(id),id);
  for(const headers of [{Origin:'https://invalid.example'},{'X-Web-Session':'bad'},{'Content-Type':'text/plain'},nav]){
    assert.equal((await post('run',run,headers)).status,403);
  }
  const preview=await (await post('parse',{markdown:run.markdown})).json();
  assert.deepEqual(preview.issues,[]);
  assert.equal(preview.cases.length,1);
  for(const change of [{baseUrl:url},{baseUrl:'http://127.0.0.1:123'},{authorized:'true'},{allowAction:false},{allowAction:1},
    {recordVideo:true},{selection:[0,0]},{selection:[]},{markdown:run.markdown+'\n缺少断言'},
    {markdown:run.markdown.repeat(21)},{variables:[]}]){
    assert.equal((await post('run',{...run,...change})).status,400,JSON.stringify(change));
  }
  for(const bad of ['https://user@host','https://host/path','file:///tmp/test','https://host?x=1']){
    await assert.rejects(()=>startWebServer({port:0,targets:[bad]}),/target/);
  }
});
test('从真实 HTTP 入口运行本机示例，浏览器不可用时不伪造运行成功和截图',async t=>{
  const {post,run}=await client(t);
  const fixture=await fetch(run.baseUrl);
  assert.match(await fixture.text(),/测试任务/);
  const events=await frames(await post('run',{...run,captureEvidence:true,recordVideo:true}));
  assert.deepEqual(events.map(x=>x.type),['start','progress','result','summary']);
  const r=events[2].data;
  t.diagnostic(r.status+' · '+r.message);
  assert.equal(events[3].data[r.status],1);
  if (r.status==='blocked') {
    assert.match(r.message,/Playwright|Chromium/);
    assert.deepEqual(r.artifacts,{});
  } else {
    assert.equal(r.status,'passed',r.message);
    assert.equal(r.checks.length,4);
    for(const [kind,mime] of [['screenshot','image/png'],['video','video/webm']]){
      const resp=await post('download',{id:r.artifacts[kind]});
      assert.equal(resp.headers.get('content-type'),mime);
      await resp.arrayBuffer();
    }
  }
});
test('仅可下载本轮授权文件，拒绝伪后缀、链接、越界、替换和前次凭证',async t=>{
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xoAAAAASUVORK5CYII=','base64');
  let dir,mode='good';
  const runner=async (options,onEvent)=>{
    dir=options.artifactDir;
    const name=mode==='outside'?'../shot.png':'shot.png';
    if(dir){
      if(mode==='link')await symlink(new URL('web-server.mjs',import.meta.url),join(dir,'shot.png'));
      else await writeFile(join(dir,'shot.png'),mode==='fake'?Buffer.alloc(32):png);
      await writeFile(join(dir,'bad.webm'),png);
    }
    const r={id:'web-1',name:'test',status:'passed',checks:[],artifacts:{screenshot:name,video:'bad.webm'}};
    onEvent(r);return {results:[r],summary:{total:1,passed:1}};
  };
  const {post,run}=await client(t,{runner});
  async function links(flags={captureEvidence:true,recordVideo:true}){
    return (await frames(await post('run',{...run,...flags})))[2].data.artifacts;
  }
  const a=await links();
  assert.ok(a.screenshot && !a.video);
  assert.equal((await post('download',{id:a.screenshot},{Origin:'https://example.org'})).status,403);
  assert.equal((await post('download',{id:'shot.png'})).status,404);
  const file=await post('download',{id:a.screenshot});
  assert.equal(file.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()),png);
  await writeFile(join(dir,'shot.png'),Buffer.concat([png,png]));
  assert.equal((await post('download',{id:a.screenshot})).status,404);
  const previous=await links(),lastDir=dir;
  for(mode of ['link','outside','fake'])assert.deepEqual(await links(),{});
  assert.equal((await post('download',{id:previous.screenshot})).status,404);
  await assert.rejects(()=>access(lastDir),{code:'ENOENT'});
  assert.deepEqual(await links({captureEvidence:'true',recordVideo:1}),{});
  assert.equal(dir,undefined);
});
test('同一时刻只运行一批；客户端断开会通知执行器停止',async t=>{
  let stopped;
  const aborted=new Promise(resolve=>{stopped=resolve;});
  const {post,run}=await client(t,{runner:async ({signal})=>{
    signal.addEventListener('abort',stopped,{once:true});
    await aborted;return {results:[],summary:{}};
  }});
  const controller=new AbortController();
  const first=await post('run',run,{},controller.signal);
  assert.equal(first.status,200);
  assert.equal((await post('run',run)).status,409);
  controller.abort();
  await Promise.race([aborted,new Promise((_,reject)=>setTimeout(()=>reject(new Error('未停止')),2000).unref())]);
});
test('Web 运行变量：原文与旧对象互斥，重复键、超限数字和错误格式在执行前被拒绝',async t=>{
  const calls=[];
  const {post,run}=await client(t,{runner:async ({variables})=>{
    calls.push(variables);
    return {results:[],summary:{}};
  }});
  const raw=JSON.stringify(run).slice(0,-1);
  for(const payload of [
    raw+',"variables":{"name":"private-marker","name":"other"}}',
    raw+',"selection":[0]}',
    raw+',"variables":{"id":9007199254740993}}',
    {...run,variables:{},variablesJson:'{}'},
    {...run,variablesJson:{}},
    ...['[]','null','{','{"name":123}','{"name":{"value":"private-marker"}}',
      '{"name":"private-marker","\\u006eame":"other"}','{"id":9007199254740993}',
      '{"id":1e400}','{"__proto__":"x"}'].map(variablesJson=>({...run,variablesJson})),
    {...run,variables:{name:'x'.repeat(8193)}},
    {...run,variables:Object.fromEntries(Array.from({length:101},(_,i)=>['key'+i,'x']))}
  ]){
    const response=await post('run',payload);
    assert.equal(response.status,400);
    assert.doesNotMatch(await response.text(),/private-marker/);
  }
  assert.deepEqual(calls,[]);
  for(const options of [{variablesJson:' {"id":"9007199254740993"} '},{variablesJson:' '},{variables:{name:'示例'}}]){
    await frames(await post('run',{...run,...options}));
  }
  assert.deepEqual(calls,[{id:'9007199254740993'},{},{name:'示例'}]);
});
