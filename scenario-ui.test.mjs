import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startServer} from './server.mjs';

const markdown=`# 目录条目状态
| 地址 | 本机合成 |
|---|---|
| 接口地址 | /catalog/check |
| 请求方式 | HTTP/GET |
| 是否登录 | 是 |
| 入参示例 | url?item=demo |
| 响应参数 | 参数名称 | 参数类型 | 参数说明 |
| status | String | 401=未登录 |
| data | object | 条目 |
| --visibility | integer | 可见性：0=隐藏，1=展示 |
| --starred | int | 收藏状态：0=未收藏，1=已收藏 |
| --title | String | 标题 |
| --stock | int | 库存 |
| --price | number | 价格 |
| --city | String | 城市 |
| --name | String | 名称 |
| 响应示例 | {"status":"1","data":{"visibility":1,"starred":0,"stock":2,"title":"示例","price":10,"city":"合成","name":"测试"}} |`;
test('Chromium：业务状态、身份配对、匿名隔离、合并请求与单项复测', async t=>{
  let browser;
  try{
    const {chromium}=await import('playwright');
    browser=await chromium.launch();
  }catch(e){
    if(e.code==='ERR_MODULE_NOT_FOUND'||e.message.includes("Executable doesn't exist"))return t.skip('请安装 Playwright 和 Chromium。');
    throw e;
  }
  t.after(()=>browser.close());
  const calls=[];
  let incorrect=true,expired=false;
  const receiver=createServer((req,res)=>{
    const identity=req.headers.authorization;
    calls.push([req.url,identity]);
    const loggedIn=identity&&!expired;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({status:loggedIn?'1':'401',data:{
      visibility:identity==='Bearer TEMP-A'?0:1,starred:identity==='Bearer TEMP-C'&&!incorrect?1:0
    }}));
  });
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));
  t.after(()=>receiver.close());
  const baseUrl='http://127.0.0.1:'+receiver.address().port;
  const projectDir=await mkdtemp(join(tmpdir(),'scenario-ui-'));
  t.after(()=>rm(projectDir,{recursive:true,force:true}));
  const server=await startServer({port:0,projectDir});
  t.after(server.close);
  const p=await browser.newPage({viewport:{width:1260,height:920}});
  p.setDefaultTimeout(6000);
  const errors=[],posts=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(r.url().endsWith('/api/scenarios/run'))posts.push(r.postDataJSON())});
  const upload=async()=>{
    await p.setInputFiles('#file',{name:'sample-qa.md',mimeType:'text/markdown',buffer:Buffer.from(markdown)});
    await p.waitForSelector('#upload:enabled');
    if(await p.isVisible('#advanced'))await p.click('#advanced');
    await p.waitForSelector('#scenarioEditor:enabled');
    await p.waitForSelector('#scenarioPlan');
  };
  const run=async()=>{
    await p.check('#scenarioAuth');
    await p.click('#scenarioRun');
    await p.waitForSelector('#scenarioDownload:enabled');
  };
  const add=async(slot,letter,tags)=>{
    if(slot)await p.click('#addIdentity');
    await p.locator('[data-alias]').nth(slot).fill('TEST-'+letter);
    await p.locator('[data-credential]').nth(slot).fill('TEMP-'+letter);
    for(const tag of tags)await p.locator('#identities article').nth(slot).locator('[data-tag="'+tag+'"]').check();
  };
  const noOverflow=async()=>assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await p.goto(server.url+'/advanced');
  await p.waitForSelector('#upload:enabled');
  await upload();
  assert.equal(await p.locator('[data-scenario]').count(),6);
  assert.match(await p.innerText('#scenarioCount'),/文档明示 5.*响应示例 1/);
  assert.equal(await p.inputValue('#scenarioStatus'),'');
  assert.ok(!await p.isChecked('#confirmExample'));
  assert.ok(!await p.isChecked('#confirmAnonymous'));
  await p.click('#project');
  await p.fill('#projectUrl',baseUrl);
  await p.selectOption('#projectAuth','bearer');
  await p.click('#saveProject');
  await p.waitForSelector('#projectDrawer',{state:'hidden'});
  await p.fill('#scenarioStatus','200');
  await p.fill('[data-scenario-query]','ITEM-42');
  await add(0,'A',['data.visibility=0','data.starred=0']);
  await add(1,'B',['data.visibility=1','data.starred=0']);
  assert.ok(await p.isDisabled('#scenarioRun'));
  assert.deepEqual(calls,[]);
  await p.check('#confirmAnonymous');
  assert.match(await p.innerText('#scenarioSummary'),/就绪 1 \/ 6/);
  await p.check('#confirmExample');
  assert.match(await p.innerText('#scenarioSummary'),/就绪 5 \/ 6/);
  assert.ok(await p.isDisabled('#scenarioAuth'));
  await p.check('#scenarioReadyOnly');
  await run();
  assert.equal(calls.length,3);
  assert.equal(calls[0][1],undefined);
  assert.ok(!Object.hasOwn(posts[0].identities.find(i=>i.anonymous),'credential'));
  assert.match(await p.innerText('#scenarioResults'),/缺有效身份/);
  await p.click('#scenarioBack');
  await add(2,'C',['data.visibility=1','data.starred=1']);
  await noOverflow();
  await run();
  assert.equal(calls.length,7);
  assert.deepEqual(calls.slice(3).map(x=>x[1]),[undefined,'Bearer TEMP-A','Bearer TEMP-B','Bearer TEMP-C']);
  assert.match(await p.innerText('#scenarioProgress'),/6\/6/);
  assert.equal(await p.locator('[data-retry]').count(),1);
  // 上一批的“已检查”只反映那一批，累计已测才允许跨批次保留。
  expired=true;
  p.once('dialog',d=>d.accept());
  await p.click('[data-retry="scenario-6"]');
  await p.waitForSelector('#scenarioDownload:enabled');
  assert.match(await p.innerText('#scenarioResults'),/前置未满足/);
  assert.match(await p.innerText('#scenarioProgress'),/0\/6.*累计已测 6\/6/);
  assert.equal(calls.length,8);
  expired=false;incorrect=false;
  p.once('dialog',d=>d.accept());
  await p.click('[data-retry="scenario-6"]');
  await p.waitForSelector('#scenarioDownload:enabled');
  assert.equal(calls.length,9);
  assert.equal(calls.at(-1)[1],'Bearer TEMP-C');
  assert.equal(posts.at(-1).identities.length,1);
  assert.equal(posts.at(-1).scenarios[0].prerequisiteId,'scenario-2');
  assert.equal(posts.at(-1).scenarios[0].prerequisiteConfirmed,true);
  assert.match(await p.innerText('#scenarioProgress'),/1\/6.*累计已测 6\/6/);
  assert.match(await p.innerText('#scenarioResults'),/上批记录/);
  const download=p.waitForEvent('download');
  await p.click('#scenarioDownload');
  const report=await readFile(await (await download).path(),'utf8');
  const deny=/TEST-[ABC]|TEMP-|ITEM-42|catalog|visibility|starred|sample-qa/;
  assert.doesNotMatch(report,deny);
  assert.equal(JSON.parse(report).previous.length,6);
  assert.equal(JSON.parse(report).previous[5].state,'前置未满足');
  assert.equal(JSON.parse(report).previous[5].businessChecked,false);
  assert.deepEqual(JSON.parse(report).cumulative,{tested:6,passed:6});
  assert.doesNotMatch(await readFile(join(projectDir,'projects.json'),'utf8'),deny);
  await upload();
  await p.setViewportSize({width:390,height:844});
  await noOverflow();
  assert.ok(!await p.isChecked('#scenarioAuth'));
  await run();
  assert.equal(calls.length,13);
  assert.equal(await p.locator('[data-retry]').count(),0);
  await noOverflow();
  expired=true;
  await p.click('#scenarioBack');
  await run();
  assert.match(await p.innerText('#scenarioResults'),/前置未满足/);
  assert.equal(await p.locator('#scenarioResults article .tag.passed').count(),1);
  // 多个身份同时失败，复测一项不能让其他失败项失去入口。
  expired=false;
  for(const [id,credential] of [['scenario-6','Bearer TEMP-C'],['scenario-4','Bearer TEMP-B']]){
    const before=calls.length;
    p.once('dialog',d=>d.accept());
    await p.click('[data-retry="'+id+'"]');
    await p.waitForSelector('#scenarioDownload:enabled');
    assert.equal(calls.length,before+1);
    assert.equal(calls.at(-1)[1],credential);
  }
  await p.click('#scenarioBack');
  await p.uncheck('#confirmExample');
  await p.check('#scenarioReadyOnly');
  await run();
  assert.equal(posts.at(-1).scenarios.length,1);
  assert.ok(!Object.hasOwn(posts.at(-1),'auth'));
  assert.equal(calls.at(-1)[1],undefined);
  await p.click('#scenarioBack');
  await p.selectOption('#scenarioTarget',{index:2});
  assert.equal(await p.locator('[data-credential]').first().inputValue(),'');
  assert.equal(await p.inputValue('[data-scenario-query]'),'');
  assert.ok(!await p.isChecked('#confirmAnonymous'));
  assert.ok(!await p.isChecked('#confirmExample'));
  assert.equal(await p.locator('#scenarioResults > *').count(),0);
  const previousCount=calls.length;
  const files=[markdown,markdown.replace('/catalog/check','/catalog/other')
    .replace('0=隐藏，1=展示','0=展示，1=隐藏')].map(text=>({
      name:'same-name.md',mimeType:'text/markdown',buffer:Buffer.from(text)
    }));
  await p.setInputFiles('#file',files);
  await p.waitForSelector('#scenarioEditor:enabled');
  const left=p.locator('[data-tag="spec-1:data.visibility=0"]').first();
  const right=p.locator('[data-tag="spec-2:data.visibility=1"]').first();
  await left.check();
  await right.check();
  assert.ok(await left.isChecked());
  assert.ok(await right.isChecked());
  assert.equal(calls.length,previousCount);
  assert.equal(await p.evaluate(()=>localStorage.length),0);
  assert.deepEqual(errors,[]);
});
