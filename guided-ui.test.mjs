import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {subscribe,unsubscribe} from 'node:diagnostics_channel';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startServer} from './server.mjs';

test('向导 · 浏览器真实请求：本机练习、报告及单项复测、上传、项目与真实身份隔离',async t=>{
  let browser;
  try{
    const {chromium}=await import('playwright');
    browser=await chromium.launch();
  }catch(e){
    if(e.code==='ERR_MODULE_NOT_FOUND'||e.message.includes("Executable doesn't exist"))return t.skip('请安装 Playwright 和 Chromium。');
    throw e;
  }
  t.after(()=>browser.close());
  const calls=[],demo=[];
  let wrong=true;
  const receiver=createServer((req,res)=>{
    const auth=req.headers.authorization;
    calls.push([req.url,auth,req.headers.cookie]);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({status:auth?'1':'401',data:{
      visibility:auth==='Bearer USER-A'?0:1,
      starred:auth==='Bearer USER-C'&&!wrong?1:0
    }}));
  });
  await new Promise(done=>receiver.listen(0,'127.0.0.1',done));
  t.after(()=>receiver.close());
  const origin='http://127.0.0.1:'+receiver.address().port;
  const projectDir=await mkdtemp(join(tmpdir(),'guided-ui-'));
  t.after(()=>rm(projectDir,{recursive:true,force:true}));
  const server=await startServer({port:0,projectDir});
  t.after(server.close);
  const config=await (await fetch(server.url+'/api/config')).json();
  const monitor=({request:r})=>{
    if(r.headers.host===new URL(config.demo).host&&r.url==='/catalog/check?item=demo'){
      demo.push([r.method,!!r.headers.authorization]);
    }
  };
  subscribe('http.server.request.start',monitor);
  t.after(()=>unsubscribe('http.server.request.start',monitor));
  const p=await browser.newPage({viewport:{width:1366,height:768}});
  p.setDefaultTimeout(4500);
  const errors=[],posts=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(r.url().endsWith('/run'))posts.push(r.postDataJSON())});
  const click=sel=>p.click(sel);
  const see=sel=>p.waitForSelector(sel);
  const top=async sel=>{
    const r=await p.locator(sel).boundingBox();
    assert.ok(r&&r.y>=0&&r.y+r.height<=768,sel+' must be above the fold');
  };
  const send=async(button='#send')=>{
    await click(button);
    await see('#reportTab[aria-current]');
    await see('.stateStats');
  };
  const doc=config.guidedDemo.documents[0].markdown.replace('item=demo','param={}');
  const upload=async(markdown=doc)=>{
    await p.setInputFiles('#file',{name:'example.md',mimeType:'text/markdown',buffer:Buffer.from(markdown)});
    await see('#view[aria-busy=false] #stateList');
  };
  const actor=async(id,values=[])=>{
    await click('[data-do=account]');
    await p.fill('#credential','USER-'+id);
    for(const [i,v] of values.entries())await p.locator('[data-tag]').nth(i).selectOption(v);
    await click('#saveActor');
  };
  const count=()=>p.locator('#stateList [data-case]').count();
  await p.goto(server.url);
  await see('#view [data-do=states]');
  await top('#view [data-do=states]');
  await click('#view [data-do=states]');await see('#stateRun');
  await top('#stateRun');
  assert.equal(await count(),6);
  assert.match(await p.innerText('#readyCount'),/6\/6.*4 次/);
  await click('#stateRun');await click('[data-do=close]');
  assert.deepEqual(demo,[]);assert.deepEqual(posts,[]);
  await click('#actorC');
  assert.match(await p.innerText('#readyCount'),/5\/6.*3 次/);
  await click('#stateRun');await send();
  assert.equal(demo.length,3);
  assert.match(await p.innerText('#view'),/本轮业务已测 5\/6/);
  assert.match(await p.innerText('[data-case=scenario-6]'),/未运行/);
  await click('#planTab');await click('#actorC');
  await p.selectOption('#statePreset','wrong');
  await click('#stateRun');await send();
  assert.equal(demo.length,7);
  assert.deepEqual(demo.slice(-4),[['GET',false],['GET',true],['GET',true],['GET',true]]);
  assert.equal(await count(),6);
  assert.match(await p.innerText('[data-case=scenario-6]'),/失败[\s\S]*业务实际 0/);
  await click('[data-do=stateRetry]');await send();
  assert.equal(demo.length,8);
  assert.equal(posts.at(-1).identities.length,1);
  assert.equal(posts.at(-1).identities[0].id,'C');
  assert.ok(!JSON.stringify(posts).includes('credential'));
  assert.match(await p.innerText('#view'),/本轮业务已测 1\/6[\s\S]*累计已测 6\/6/);
  assert.match(await p.innerText('[data-case=scenario-6]'),/历史.*失败/);
  await click('#goStates');await upload();
  assert.equal(await count(),6);
  await click('#project');await p.fill('#projectUrl',origin);
  await p.selectOption('#projectAuth','bearer');await click('#saveProject');await see('#stateRun');
  await top('#stateRun');
  await click('#stateRun');
  assert.deepEqual(calls,[]);
  assert.ok((await p.innerText('#panel')).includes(origin+'/catalog/check?param=%7B%7D'));
  await send();
  assert.deepEqual(calls,[['/catalog/check?param=%7B%7D',undefined,undefined]]);
  assert.ok(!Object.hasOwn(posts.at(-1),'guidedPreset'));
  assert.equal(await count(),6);
  assert.match(await p.innerText('#view'),/本轮业务已测 1\/6/);
  await actor('A',['data.visibility=0','data.starred=0']);
  await actor('B',['data.visibility=1','data.starred=0']);
  await actor('C',['data.visibility=1','data.starred=1']);
  await click('#stateRun');await send();
  assert.equal(calls.length,4);
  assert.match(await p.innerText('#view'),/本轮业务已测 5\/6[\s\S]*累计已测 6\/6/);
  assert.ok(posts.at(-1).scenarios.every(x=>x.status===null));
  wrong=false;await click('[data-do=stateRetry]');await send();
  assert.equal(calls.length,5);
  assert.equal(calls.at(-1)[1],'Bearer USER-C');
  assert.match(await p.innerText('#view'),/本轮业务已测 1\/6[\s\S]*累计已测 6\/6 · 通过 6 项/);
  assert.doesNotMatch(await p.innerText('body'),/USER-/);
  assert.doesNotMatch(await readFile(join(projectDir,'projects.json'),'utf8'),/USER-|catalog|param/);
  await click('#goStates');await upload();
  assert.equal(await p.locator('#project').count(),0);
  await actor('A');await click('#stateRun');await send('#observe');
  assert.match(await p.innerText('#view'),/本轮业务已测 0\/6/);
  await click('#goStates');await click('#view [data-do=states]');await see('#stateRun');
  await p.setViewportSize({width:390,height:844});
  await click('#stateRun');await send();
  assert.equal(calls.length,6);
  assert.equal(demo.length,12);
  assert.ok(!JSON.stringify(posts.at(-1)).includes('USER-'));
  assert.ok(await p.evaluate(()=>!localStorage.length&&!sessionStorage.length&&document.documentElement.scrollWidth<=innerWidth));
  await click('#goStates');await upload();
  await click('[data-do=project]');await p.fill('#projectUrl',origin);
  await p.fill('#projectName','仅匿名');
  await click('#saveProject');await see('#stateRun');
  await click('[data-do=account]');await click('[data-do=projectLogin]');
  assert.equal(await p.inputValue('#projectUrl'),origin);
  assert.equal(await p.inputValue('#projectAuth'),'none');
  await click('[data-do=close]');
  assert.equal(calls.length,6);
  await click('#goFields');await see('#upload');
  assert.equal(new URL(p.url()).pathname,'/advanced');
  assert.deepEqual(errors,[]);
});
