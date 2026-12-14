import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startServer} from './server.mjs';

const write=`| **地址** | 测试环境：<https://lab.invalid/catalog/bookmark>　正式环境：<https://live.invalid/catalog/bookmark> |
| --- | --- |
| **接口说明** | 管理目录书签 |
| **API版本** | 0.1 |
| **后端对接人** | sample-contact |
| **请求方式** | HTTP/POST |
| **是否登录** | 是 |
| **请求参数** | 参数名称 | 参数类型 | 参数说明 |
| <br> | entryKey | <br> | <br> |
| <br> | 入参规范 | [公共规范](https://help.invalid/guide) |
| **响应参数** | 参数名称 | 参数类型 |
| resultCode | String |
| detailText | String |`;
const encrypted=`| **地址** | 测试环境：<https://lab.invalid/catalog/list>　正式环境：<https://live.invalid/catalog/list> |
| --- | --- |
| **请求方式** | HTTP/GET |
| **是否登录** | 否 |
| **请求头部** | 参数名称 | 参数类型 | 参数说明 |
| <br> | X-Method | Integer | 加密类型固定为2 |
| **请求参数** | 参数名称 | 参数类型 | 参数说明 |
| <br> | pack | String | 加密标识，必填 |
| **入参规范** | [公共规范](https://help.invalid/guide) |
| **入参示例** | {"pack":"placeholder-only"} |
| **响应参数** | 参数名称 | 参数类型 | 参数说明 |
| <br> | resultCode | String | 返回状态 |
| <br> | record | Object | 记录 |
| <br> | ..........refId | Integer | 目录编号 |
| **响应示例** | {"resultCode":"sample-only","record":{"refId":321}} |`;

const cookie=String.raw`| **地址** | <https://lab.invalid/entry/read>[<br>](https://help.invalid/guide) |
|---|---|
| **请求方式** | HTTP/GET |
| **是否登录** | 是 |
| **请求参数<br>** | 参数名称 | 参数类型 | 参数说明 |
| **入参规范** | [公共规范](https://help.invalid/rules) |
| **请求示例** | Headers:Content-Type:application/json<br>Cookie:sample_session=opaque-value |
| **响应参数** | 参数名称 | 参数类型 | 参数说明 |
| title | String | 标题 |
| kind | Integer | 分类 |
| **备注** | 两个字段位于示例的 record 中 |
| **响应示例** | {"record":{"title":"sample-only","kind":7}} |
| 调用后端业务接口 | 路径 | 示例 | 描述 | 入参 | 返回 |
| 参考 | https://map.invalid/service | 演示 | 不访问 | 无 | 无 |`;
const aggregate=String.raw`| **地址** | https://lab.invalid/entry/parts |
|---|---|
| **请求方式** | HTTP/GET |
| **是否登录** | 是 |
| **请求参数** | 参数名称 | 参数类型 | 参数说明 |
| <br> | groupKey | String | 分类 |
| <br> | cookie | String | 会话标识 |
| **响应参数** | 参数名称 | 参数类型 | 参数说明 |
| allRecords | List | 记录 |
| info | Object | 补充信息 |
| \-source | String | 来源 |
| \-group | Arrar | 分类 |
| **响应示例** | {"allRecords":"bad" "info":{"source":"sample"}} |`;
const pagination=String.raw`| **地址** | https://lab.invalid/collection/next |
|---|---|
| **请求方式** | HTTP/GET |
| **是否登录** | 否 |
| **请求参数** | 参数名称 | 参数类型 | 参数说明 | 默认值 | 是否必填 |
| <br> | page | int | 当前页 | 1 | 否 |
| <br> | pageSize | int | 每页条数 | 10 | 否 |
| cursor | String | 后续请求携带首次返回时间 | | 否 |
| **响应参数** | 参数名称 | 参数类型 | 参数说明 |
| <br> | **phase** | Integer | 状态：0=未开始，1=开始，2=运行，3=结束 |
| **record** | object | 条目 |
| count | Integer | 记录数 |
| **record** | object | 详情 |
| count | Integer | 记录数 |`;

test('离线计划 · 写操作、加密查询、身份、嵌套和分页，清除旧报告，只复制通用问题，不执行',async t=>{
  let browser;
  try{
    const {chromium}=await import('playwright');
    browser=await chromium.launch();
  }catch(e){
    if(e.code==='ERR_MODULE_NOT_FOUND'||e.message.includes("Executable doesn't exist"))return t.skip('请安装 Playwright 和 Chromium。');
    throw e;
  }
  t.after(()=>browser.close());
  const projectDir=await mkdtemp(join(tmpdir(),'offline-ui-'));
  t.after(()=>rm(projectDir,{recursive:true,force:true}));
  const app=await startServer({port:0,projectDir});
  t.after(app.close);
  const p=await browser.newPage({viewport:{width:1366,height:768}});
  p.setDefaultTimeout(4500);
  await p.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:app.url});
  const errors=[],requests=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>requests.push(r.url()));
  await p.goto(app.url);
  await p.click('#view [data-do=states]');
  await p.click('#stateRun');await p.click('#send');
  await p.waitForSelector('.stateStats');
  requests.length=0;
  const sensitive=/\.invalid|sample-contact|private-name|placeholder-only|sample-only|321|sample_session|opaque-value/;
  async function upload(markdown,width){
    await p.setViewportSize({width,height:768});
    await p.setInputFiles('#file',{name:'private-name.md',mimeType:'text/markdown',buffer:Buffer.from(markdown)});
    await p.waitForSelector('#view[aria-busy=false] #draftPlan');
    assert.equal(await p.locator('[data-draft-card]').count(),4);
    assert.equal(await p.locator('#stateRun,#project,#credential,[data-do=preview],.stateStats,.ok').count(),0);
    assert.equal(await p.isDisabled('#reportTab'),true);
    assert.equal(await p.isVisible('#goFields'),false);
    assert.match(await p.innerText('#localNotice'),/仅生成计划/);
    const text=await p.innerText('body');
    assert.match(text,/已读懂 1 个接口 · 暂不能执行/);
    assert.match(text,/已发送 0 次/);
    const count=await p.locator('[data-suggestion]').count();
    assert.ok(text.includes('建议检查 '+count+' 项'));
    assert.doesNotMatch(text,sensitive);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const box=await p.locator('#copyDraft').boundingBox();
    assert.ok(box.y>=0&&box.y+box.height<=768);
    await p.click('#copyDraft');
    await p.waitForFunction(()=>document.getElementById('copyStatus').textContent.includes('已复制'));
    const copy=await p.evaluate(()=>navigator.clipboard.readText());
    assert.doesNotMatch(copy,sensitive);
    assert.doesNotMatch(copy,/catalog|entryKey|resultCode|X-Method|pack|refId/);
    assert.match(copy,/成功、失败/);
    assert.deepEqual(requests.splice(0),['/api/smart/parse','/api/draft/parse'].map(path=>app.url+path));
    return {text,copy};
  }
  const post=await upload(write,1366);
  assert.match(post.text,/POST .*需要登录/);
  assert.match(post.text,/entryKey/);
  assert.match(post.text,/写操作/);
  assert.match(post.copy,/安全提交/);
  const get=await upload(encrypted,320);
  assert.match(get.text,/GET .*无需登录/);
  assert.match(get.text,/固定为 2/);
  assert.match(get.text,/必填/);
  assert.match(get.text,/record\.refId/);
  assert.match(get.text,/第 14 行/);
  assert.match(get.copy,/加密/);
  const login=await upload(cookie,1366);
  assert.match(login.text,/Cookie/);
  assert.equal(await p.locator('[data-suggestion=auth]').count(),1);
  assert.match(login.copy,/测试身份/);
  const nested=await upload(aggregate,390);
  assert.match(nested.text,/需核对/);
  assert.match(nested.text,/info\.source/);
  const page=await upload(pagination,1366);
  assert.match(page.copy,/前次结果/);
  assert.equal(await p.locator('[data-suggestion=state]').count(),4);
  assert.equal(await p.locator('[data-suggestion=dependency]').count(),1);
  assert.equal(await p.locator('[data-suggestion=default]').count(),2);
  const card=await p.textContent('[data-draft-card="2"]');
  assert.match(card,/默认值 10/);
  assert.doesNotMatch(card,/count|record/);
  assert.match(await p.textContent('[data-draft-card="4"]'),/待定位/);
  await p.click('#goStates');
  await p.click('#view [data-do=states]');
  await p.waitForSelector('#stateRun');
  assert.equal(await p.isDisabled('#reportTab'),true);
  assert.equal(await p.isVisible('#goFields'),true);
  assert.match(await p.innerText('#localNotice'),/确认后/);
  assert.deepEqual(requests,[app.url+'/api/scenarios/parse']);
  assert.deepEqual(errors,[]);
});
