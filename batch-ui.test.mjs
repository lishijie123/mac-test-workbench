import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startServer } from './server.mjs';

const sample = await readFile(new URL('./spec-sample.md',import.meta.url),'utf8');
const data = {ok:true,a:1,b:2,c:3,d:4,e:5,f:6,g:7};
const spec = sample.replace('是否登录 | 否','是否登录 | 是')
  .replace('| 响应示例 |', [...'abcdefg','unknown'].map(k=>'| '+k+' | number | 字段 |').join('\n')+'\n| 响应示例 |')
  .replace('{"ok":true}',JSON.stringify(data));
const file = markdown => ({name:'spec.md',mimeType:'text/markdown',buffer:Buffer.from(markdown)});

test('Chromium：真实本机规格表导入、项目会话、选择与重导、失败复测和环境失效', async t => {
  let browser;
  try {
    const {chromium}=await import('playwright');
    browser=await chromium.launch();
  } catch(e) {
    if(e.code==='ERR_MODULE_NOT_FOUND'||e.message.includes("Executable doesn't exist"))return t.skip('请安装 Playwright 和 Chromium。');
    throw e;
  }
  t.after(()=>browser.close());
  const calls=[];
  let fail=false;
  const receiver=createServer((req,res)=>{
    calls.push([req.url,req.headers.authorization]);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(fail?{...data,a:'1'}:data));
  });
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));
  t.after(()=>receiver.close());
  const baseUrl='http://127.0.0.1:'+receiver.address().port;
  const projectDir=await mkdtemp(join(tmpdir(),'spec-ui-'));
  t.after(()=>rm(projectDir,{recursive:true,force:true}));
  const server=await startServer({port:0,projectDir});
  t.after(server.close);
  const p=await browser.newPage({viewport:{width:1280,height:850}});
  p.setDefaultTimeout(6000);
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  const posts=[];
  p.on('request',r=>{if(r.method()==='POST')posts.push([new URL(r.url()).pathname,r.postDataJSON()])});
  const upload=async markdown=>{
    await p.setInputFiles('#file',Array.isArray(markdown)?markdown.map(file):file(markdown));
    await p.waitForSelector('#batchEditor:enabled');
    await p.waitForSelector('#batchPlan');
  };
  const run=async ()=>{
    await p.check('#batchAuth');
    await p.click('#batchRun');
    await p.waitForSelector('#batchDownload:enabled');
  };
  const checks=selector=>p.locator(selector).count();
  const noOverflow=async()=>assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await p.goto(server.url);
  await p.waitForSelector('#upload:enabled');
  await upload(spec);
  assert.equal(await checks('#batchList [data-line]'),9);
  await p.click('#project');
  await p.fill('#projectUrl',baseUrl+'/');
  await p.selectOption('#projectAuth','bearer');
  await p.fill('#projectToken','TEST_SESSION_ONLY');
  await p.click('#saveProject');
  await p.waitForSelector('#projectDrawer',{state:'hidden'});
  await p.fill('[data-query]','sample-query');
  await p.fill('#batchStatus','200');
  await p.click('#acceptSuggestions');
  assert.equal(await checks('#batchList [data-line]:checked'),8);
  await p.fill('[data-query]','界'.repeat(1000));
  assert.ok(await p.isDisabled('#batchAuth'));
  await p.fill('[data-query]','sample-query');
  await p.fill('#batchToken',' invalid');
  assert.ok(await p.isDisabled('#batchAuth'));
  await p.fill('#batchToken','TEST_SESSION_ONLY');
  assert.ok(await p.isDisabled('#batchRun'));
  assert.deepEqual(calls,[]);
  await run();
  assert.deepEqual(calls,[['/health?region=sample-query','Bearer TEST_SESSION_ONLY']]);
  assert.match(await p.textContent('#batchResults'),/仅结构通过/);
  assert.match(await p.textContent('#batchResults'),/已测 8\/9/);
  const forbidden=/TEST_SESSION_ONLY|sample-query|spec\.md|health/;
  assert.doesNotMatch(await readFile(join(projectDir,'projects.json'),'utf8'),forbidden);
  assert.doesNotMatch(JSON.stringify(posts.find(([url])=>url==='/api/projects')),forbidden);
  assert.equal(await p.evaluate(()=>localStorage.length),0);

  // 同名同原文且同项目才复用刚才的方案，授权永远不复用。
  await upload(spec);
  assert.equal(await p.inputValue('[data-query]'),'sample-query');
  assert.ok(!await p.isChecked('#batchAuth'));
  assert.ok(await p.isDisabled('#batchRun'));
  await run();
  assert.equal(calls.length,2);
  const second=spec.replace('/health','/other');
  await upload(second);
  assert.equal(await p.inputValue('[data-query]'),'');
  assert.equal(await p.inputValue('#batchToken'),'TEST_SESSION_ONLY');
  assert.equal(await checks('#batchList [data-line]:checked'),0);
  await p.fill('[data-query]','item');
  await p.fill('#batchStatus','200');
  await p.click('#acceptSuggestions');
  await run();
  assert.deepEqual(calls.at(-1),['/other?region=item','Bearer TEST_SESSION_ONLY']);

  // 即使文件同名，也只执行明确就绪的第二条。
  await upload([spec,second]);
  await p.setViewportSize({width:390,height:844});
  await p.fill('[data-query="spec2Query0"]','second');
  await p.fill('#batchStatus','200');
  await p.click('#acceptSuggestions');
  assert.match(await p.textContent('#batchRun'),/仅测试就绪 1 条 · 另 1 条未测/);
  await noOverflow();
  fail=true;
  await run();
  assert.equal(calls.length,4);
  assert.deepEqual(calls.at(-1),['/other?region=second','Bearer TEST_SESSION_ONLY']);
  const payload=posts.filter(([url])=>url==='/api/run').at(-1)[1];
  assert.deepEqual(payload.batchOptions.map(o=>o.id),['spec-2']);
  assert.deepEqual(Object.keys(JSON.parse(payload.variablesJson)).sort(),['spec2Credential','spec2Query0']);
  assert.match(await p.textContent('#batchResults'),/断言失败/);
  assert.match(await p.textContent('#batchResults'),/未执行/);
  await noOverflow();
  fail=false;
  p.once('dialog',d=>d.accept());
  await p.getByText('同环境复测此项').click();
  await p.waitForSelector('#batchDownload:enabled');
  assert.equal(calls.length,5);
  assert.deepEqual(calls.at(-1),calls.at(-2));
  assert.match(await p.textContent('#batchResults'),/上次结果：断言失败/);

  await upload([second,spec]);
  assert.equal(await p.inputValue('[data-query="spec2Query0"]'),'');
  await p.selectOption('#batchTarget',{index:2});
  assert.equal(await p.inputValue('#batchToken'),'');
  assert.equal(await p.inputValue('#batchStatus'),'');
  assert.equal(await checks('#batchList [data-line]:checked'),0);
  assert.ok(await p.isHidden('#batchReport'));
  assert.ok(await p.isDisabled('#batchDownload'));
  assert.equal(calls.length,5);
  await p.click('#leaveBatch');
  await p.click('#batchExample');
  await p.waitForSelector('#batchEditor:enabled');
  assert.equal(await p.textContent('#batchIssues'),'');
  await p.fill('[data-query]','sample');
  await p.fill('#batchStatus','200');
  await p.click('#acceptSuggestions');
  await run();
  assert.match(await p.textContent('#batchResults'),/仅结构通过/);
  await p.click('#batchBack');
  await p.click('#batchReturn');
  await p.click('#batchBack');
  await p.fill('#batchStatus','202');
  assert.ok(await p.isHidden('#batchReturn'));
  assert.ok(await p.isDisabled('#batchDownload'));
  assert.deepEqual(errors,[]);
});
