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
| 入参示例 | url?param={} |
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
test('Chromium：智能首测的真实匿名请求、逐次登录授权及观察、缺项和高级入口',async t=>{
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
  let code=200,response='{"status":"401"}';
  const receiver=createServer((req,res)=>{
    calls.push({url:req.url,method:req.method,headers:req.headers});
    if(code===302)res.setHeader('Location','/do-not-follow');
    res.writeHead(code,{'Content-Type':'application/json'});
    res.end(response);
  });
  await new Promise(done=>receiver.listen(0,'127.0.0.1',done));
  t.after(()=>receiver.close());
  const baseUrl='http://127.0.0.1:'+receiver.address().port;
  const projectDir=await mkdtemp(join(tmpdir(),'smart-ui-'));
  t.after(()=>rm(projectDir,{recursive:true,force:true}));
  const server=await startServer({port:0,projectDir});
  t.after(server.close);
  const context=await browser.newContext({viewport:{width:1366,height:768}});
  const p=await context.newPage();
  p.setDefaultTimeout(4500);
  const errors=[],posts=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(r.url().endsWith('/api/smart/run'))posts.push(r.postDataJSON())});
  const upload=async(doc=markdown)=>{
    await p.setInputFiles('#file',{name:'catalog.md',mimeType:'text/markdown',buffer:Buffer.from(doc)});
    await p.waitForSelector('#smartPanel:enabled');
  };
  const project=async(mode,name,token='')=>{
    await p.click('#project');
    await p.fill('#projectUrl',baseUrl);await p.fill('#projectName',name);
    await p.selectOption('#projectAuth',mode);
    if(mode==='header')await p.fill('#projectHeader','X-Testing');
    if(token)await p.fill('#projectToken',token);
    await p.click('#saveProject');await p.waitForSelector('#projectDrawer',{state:'hidden'});
  };
  const report=async(btn='#smartSend')=>{
    const n=calls.length;
    await p.click(btn);await p.waitForSelector('#smartResult h2');
    assert.equal(calls.length,n+1);
    return p.innerText('#smartReport');
  };
  await p.goto(server.url+'/advanced');
  await p.waitForSelector('#upload:enabled');
  assert.equal(await p.innerText('#guideStep'),'1/4');
  assert.match(await p.innerText('#guideText'),/只需设置一次/);
  await project('bearer','演示项目','TEMP-A');
  assert.equal(await p.innerText('#guideStep'),'2/4');
  await upload();
  assert.equal(await p.innerText('#guideStep'),'3/4');
  const y=await p.locator('#smartRun').boundingBox();
  assert.ok(y.y>=0&&y.y+y.height<=768);
  assert.equal(await p.evaluate(()=>scrollY),0);
  assert.equal(await p.locator('input:visible,select:visible,textarea:visible').count(),0);
  assert.equal(await p.locator('button.primary:visible').count(),1);
  assert.match(await p.innerText('#smartPlan'),/识别 6 个检查点[\s\S]*未登录[\s\S]*param=\{\}/);
  await p.click('#smartRun');
  assert.ok((await p.innerText('#smartDialog')).includes(baseUrl+'/catalog/check?param=%7B%7D'));
  assert.equal(await p.textContent('#guideTitle'),'核对后再发送');
  assert.doesNotMatch(await p.innerText('#smartDialog'),/TEMP-A/);
  assert.deepEqual(calls,[]);assert.deepEqual(posts,[]);
  const first=await report();
  assert.equal(await p.innerText('#guideStep'),'4/4');
  assert.match(first,/业务码符合预期[\s\S]*HTTP 200 · 仅记录[\s\S]*实际 "401"[\s\S]*5 项本轮未测/);
  assert.equal(calls[0].url,'/catalog/check?param=%7B%7D');
  assert.equal(calls[0].method,'GET');
  assert.equal(calls[0].headers.authorization,undefined);
  assert.equal(calls[0].headers.cookie,undefined);
  assert.ok(!Object.hasOwn(posts[0],'credential'));
  assert.ok(!Object.hasOwn(posts[0],'query'));
  await p.click('#smartUnlock');assert.equal(calls.length,1);
  response='{"status":"1"}';
  const observe=await report('#smartObserve');
  assert.match(observe,/仅观察返回，未验证业务值/);
  assert.equal(calls[1].headers.authorization,'Bearer TEMP-A');
  assert.equal(posts[1].confirmExample,false);
  assert.equal(await p.locator('#smartReport .passed').count(),0);
  const again=async()=>{
    await p.click('#smartAgain');await p.click('#smartRun');return report();
  };
  response='{"status":401}';
  assert.match(await again(),/业务码不符合预期[\s\S]*实际 401（number）/);
  response='{"status":"401"}';
  for(code of [302,500]){
    assert.match(await again(),/业务码无法验证/);
    assert.equal(await p.locator('#smartReport .passed').count(),0);
  }
  code=200;response='not-json';
  assert.match(await again(),/业务码无法验证/);
  response='{"status":"401"}';
  await p.click('#smartAgain');await p.click('#smartRun');await p.click('#smartCancel');
  assert.equal(calls.length,6);
  await p.click('#smartRun');await p.click('#smartEdit summary');
  await p.fill('#smartQuery','test');
  assert.ok((await p.innerText('#smartUrl')).endsWith('param=test'));
  await report();
  assert.equal(calls.at(-1).url,'/catalog/check?param=test');
  assert.equal(posts.at(-1).confirmQuery,true);
  await p.click('#smartUnlock');response='{"status":"1"}';
  assert.match(await report(),/当前账号 · 业务码符合预期/);
  assert.equal(calls.at(-1).url,'/catalog/check?param=test');
  await project('none','匿名项目');
  assert.equal(await p.isVisible('#smartReport'),false);
  assert.equal(await p.inputValue('#batchToken'),'');
  await upload(markdown.replace('param={}','param=待填'));
  assert.ok(await p.isDisabled('#smartRun'));
  await p.fill('#smartValue','demo');await p.click('#smartRun');await report();
  assert.equal(calls.at(-1).url,'/catalog/check?param=demo');
  await p.click('#smartUnlock');
  const skip=await p.locator('#smartSkip').boundingBox();
  assert.ok(skip.y>=0&&skip.y+skip.height<=768);
  await p.click('#smartSkip');
  assert.equal(calls.length,9);
  await project('header','授权项目');await upload();
  await p.click('#smartRun');await report();
  assert.equal(calls.at(-1).headers['x-testing'],undefined);
  await p.click('#smartUnlock');
  await p.fill('#smartToken','TEST-B');await p.click('#smartLoginRun');
  assert.doesNotMatch(await p.innerText('#smartDialog'),/TEST-B/);
  await report();assert.equal(calls.at(-1).headers['x-testing'],'TEST-B');
  assert.equal(await p.inputValue('#batchToken'),'');
  await p.click('#smartUnlock');
  assert.match(await report('#smartObserve'),/本轮业务已测 0\/6/);
  await p.click('#smartUnlock');
  assert.match(await report(),/当前账号 · 业务码符合预期/);
  assert.equal(calls.at(-1).headers['x-testing'],'TEST-B');
  assert.equal(await p.inputValue('#batchToken'),'');
  await p.click('#advanced');await p.waitForSelector('#scenarioPlan');
  assert.equal(await p.inputValue('#scenarioStatus'),'');
  assert.ok(!await p.isChecked('#confirmExample'));
  await p.click('#fieldTab');await p.waitForSelector('#batchPlan');
  await p.click('#smartTab');
  assert.equal(await p.isVisible('#smartReport'),false);
  await p.setViewportSize({width:390,height:844});
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const plain=await readFile(new URL('./spec-sample.md',import.meta.url),'utf8');
  response='{"status":"401"}';
  await upload(markdown+'\n| 使用备注 | 未登录时 HTTP 状态码：401 |');
  await p.click('#smartRun');
  assert.match(await report(),/HTTP 不符合预期/);
  assert.equal(await p.locator('#smartReport .passed').count(),0);
  await upload(plain);
  assert.equal(await p.innerText('#smartRun'),'观察一次返回');
  await p.click('#smartRun');
  assert.match(await report(),/本轮未验证任何业务检查点/);
  assert.equal(calls.at(-1).headers['x-testing'],undefined);
  assert.equal(posts.at(-1).confirmExample,false);
  await upload(plain.replace('是否登录 | 否','是否登录 | 是'));
  assert.ok(await p.isDisabled('#smartRun'));
  await p.fill('#smartPreviewToken','TEST-C');
  await p.click('#smartRun');await report();
  assert.equal(calls.at(-1).headers['x-testing'],'TEST-C');
  assert.equal(posts.at(-1).confirmExample,false);
  await p.setInputFiles('#file',{name:'steps.md',mimeType:'text/markdown',buffer:Buffer.from('| 用例名称 | 步骤 | 前置条件 | 测试数据 |')});
  await p.waitForSelector('#alert');
  assert.match(await p.innerText('#alert'),/原文件无需修改/);
  await p.setInputFiles('#file',{name:'cases.md',mimeType:'text/markdown',buffer:Buffer.from('| 编号 | 用例名称 | 前置条件 | 操作步骤 | 预期结果 |\n|---|---|---|---|---|\n| 1 | 查看 | 无 | 打开 | 可见 |')});
  await p.waitForSelector('#upload:enabled');
  assert.match(await p.innerText('#alert'),/原文件无需修改/);
  assert.ok(!await p.isVisible('#plan'));
  await p.reload();await upload();
  assert.equal(await p.inputValue('#smartTarget'),'');
  assert.equal(await p.isVisible('#smartRun'),false);
  assert.ok(!await p.isVisible('#firstGuide'));
  const storage=()=>p.evaluate(()=>[{...localStorage},{...sessionStorage}]);
  assert.deepEqual(await storage(),[{}, {'api-guide-v1':'seen'}]);
  await p.click('#guideToggle');
  assert.equal(await p.innerText('#guideStep'),'1/4');
  await p.keyboard.press('Escape');
  assert.ok(!await p.isVisible('#firstGuide'));
  await p.click('#guideToggle');
  await p.locator('#guideSkip').focus();await p.keyboard.press('Enter');
  assert.ok(await p.locator('#guideToggle').evaluate(e=>e===document.activeElement));
  assert.deepEqual(await storage(),[{'api-guide-v1':'off'},{'api-guide-v1':'seen'}]);
  const fresh=await p.context().newPage();
  await fresh.setViewportSize({width:320,height:700});
  await fresh.goto(server.url+'/advanced');await fresh.waitForSelector('#guideToggle:enabled');
  assert.ok(!await fresh.isVisible('#firstGuide'));
  await fresh.locator('#guideToggle').focus();await fresh.keyboard.press('Enter');
  assert.ok(await fresh.isVisible('#firstGuide'));
  assert.ok(await fresh.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await fresh.click('#guideSkip');
  await fresh.close();
  assert.doesNotMatch(await readFile(join(projectDir,'projects.json'),'utf8'),/TEMP-A|TEST-B|catalog/);
  assert.equal(calls.length,16);
  assert.deepEqual(errors,[]);
});
