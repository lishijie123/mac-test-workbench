import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { startServer } from './server.mjs';
import { startWebServer } from './web-server.mjs';

async function dialog(page, trigger, accept = false) {
  let message;
  page.once('dialog', async d => {
    message = d.message();
    await (accept ? d.accept() : d.dismiss());
  });
  await trigger();
  assert.ok(message, '需要先确认');
  return message;
}

test('真实 Chromium 操作工作台：选择范围、报告失效和变量原文', async t => {
  let browser;
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
  } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND' || e.message.includes("Executable doesn't exist")) {
      return t.skip('需要 Playwright 和 Chromium，请先运行 npm run install:browser。');
    }
    throw e;
  }
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const calls = [];
  const target = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url);
    res.end('ok');
  });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  t.after(() => target.close());
  const base = 'http://127.0.0.1:' + target.address().port;
  const app = await startServer({ port:0, targets:[base] });
  t.after(app.close);
  const api = async markdown => {
    await page.goto(app.url+'/advanced');
    await page.fill('#md', markdown);
    await page.click('#parse');
    await page.waitForSelector('#plan');
  };
  const done = () => page.waitForSelector('#download:enabled');
  const noReport = async () => {
    assert.ok(await page.isHidden('#report'));
    assert.ok(await page.isDisabled('#download'));
    assert.equal(await page.locator('#entries > *').count(), 0);
  };

  await t.test('重跑仅发已勾选的失败只读请求；无交集、零选择和取消确认均不发', async () => {
    const docs = ['GET /a','GET /b','HEAD /c','POST /d'].map((method,i) =>
      '## 用例'+i+'\n- 请求：'+method+'\n- 预期状态码：'+(i===1?200:202));
    await api(docs.join('\n\n'));
    await page.selectOption('#base', base);
    await page.check('#auth');
    await page.check('#write');
    await page.click('#run');
    await done();
    const original = ['GET /a','GET /b','HEAD /c','POST /d'];
    assert.deepEqual(calls, original);
    await page.uncheck('#case0');
    await page.uncheck('#case2');
    await page.check('#auth');
    assert.ok(await page.isDisabled('#retry'));
    await page.uncheck('#case1');
    await page.uncheck('#case3');
    await page.check('#auth');
    assert.ok(await page.isDisabled('#retry'));
    await page.check('#case2');
    assert.ok(await page.isDisabled('#retry'), '改变选择要重新授权');
    await page.check('#auth');
    const retry = () => page.click('#retry');
    const message = await dialog(page, retry);
    assert.match(message, /#3 HEAD · 用例2/);
    assert.doesNotMatch(message, /用例[013]/);
    assert.deepEqual(calls, original);
    await dialog(page, retry, true);
    await done();
    assert.deepEqual(calls, [...original,'HEAD /c']);
    assert.equal(await page.locator('#entries > *').count(), 1);
    await page.uncheck('#case2');
    await page.check('#case0');
    await page.check('#case1');
    await page.check('#auth');
    await page.click('#run');
    await done();
    await page.uncheck('#case0');
    await page.check('#auth');
    assert.ok(await page.isDisabled('#retry'));
    await page.check('#case0');
    await page.check('#auth');
    await dialog(page, retry, true);
    await done();
    assert.deepEqual(calls, [...original,'HEAD /c','GET /a','GET /b','GET /a']);
  });

  await t.test('规格表参数超长时立即撤下上一批通过结果和下载入口', async () => {
    await api(await readFile(new URL('./spec-sample.md', import.meta.url),'utf8'));
    await page.fill('#spec input[placeholder*="三位数"]', '200');
    await page.check('#spec input[type=checkbox]');
    await page.getByText('核对并生成预览').click();
    await page.waitForSelector('#runtime');
    await page.selectOption('#base', {index:1});
    await page.fill('#runtime input','local');
    await page.check('#auth');
    await page.click('#run');
    await done();
    assert.equal(await page.locator('#entries [data-status=passed]').count(), 1);
    assert.match(await page.textContent('#entries'), /未校验业务值/);
    assert.ok(await page.isDisabled('#run'));
    await page.check('#auth');
    // No input changes: a rejected new batch must still invalidate the last result.
    await page.route(app.url+'/api/run', route => route.fulfill({
      status:409, json:{error:'已有测试在运行'}
    }), {times:1});
    await page.click('#run');
    await page.waitForSelector('#alert');
    await noReport();
    await page.check('#auth');
    await page.click('#run');
    await done();
    await page.fill('#runtime input', 'x'.repeat(8300));
    await page.check('#auth');
    await noReport();
    assert.ok(await page.isDisabled('#run'));
    assert.match(await page.textContent('#note'), /8192/);
  });

  await t.test('API 运行变量中重复键和不安全整数均在发送前拒绝，400 不保留旧报告', async () => {
    calls.length=0;
    await api('## 参数\n- 请求：GET /test?id={{id}}\n- 预期状态码：200');
    await page.selectOption('#base',base);
    await page.click('#settings summary');
    for(const value of ['{"id":"A"}','{"id":"A","id":"B"}','{"id":9007199254740993}']){
      await page.fill('#variables',value);
      await page.check('#auth');
      const response = page.waitForResponse(r => r.url()===app.url+'/api/run');
      await page.click('#run');
      const r = await response;
      if(value==='{"id":"A"}') {
        await done();
      } else {
        assert.equal(r.status(),400);
        await page.waitForSelector('#alert');
        await noReport();
      }
      assert.deepEqual(calls,['GET /test?id=A']);
    }
  });

  await t.test('Web 编辑、重新解析和切换环境撤下证据；取消替换保留草稿；重复变量拒绝', async t => {
    const web = await startWebServer({port:0,targets:[base]});
    t.after(web.close);
    await page.goto(web.url);
    await page.click('#sample');
    const run = async capture => {
      await page.waitForSelector('#preview input');
      await page.check('#authorized');
      await page.check('#action');
      if(capture) {
        await page.check('#capture');
        await page.check('#video');
      }
      const response = page.waitForResponse(r => r.url()===web.url+'/api/run');
      await page.click('#run');
      await page.waitForSelector('#stop',{state:'hidden'});
      return (await response).status();
    };
    assert.equal(await run(true),200);
    assert.equal(await page.locator('#results button').count(),2);
    assert.match(await page.textContent('#stage'), /通过 1/);
    const sample = await page.inputValue('#md');
    const edited = sample.trimEnd()+'（新期望）';
    await page.fill('#md',edited);
    await page.click('#parse');
    await page.waitForSelector('#preview input');
    assert.match(await page.textContent('#stage'), /尚未运行/);
    assert.equal(await page.locator('#results > *').count(),0);
    assert.ok(await page.isHidden('#progress'));
    await dialog(page,() => page.click('#sample'));
    await dialog(page,() => page.setInputFiles('#file',{name:'other.md',mimeType:'text/markdown',buffer:Buffer.from(sample)}));
    assert.equal(await page.inputValue('#md'),edited);
    await dialog(page,() => page.click('#sample'),true);
    assert.equal(await run(false),200);
    await page.selectOption('#target',base);
    assert.equal(await page.locator('#results > *').count(),0);
    assert.match(await page.textContent('#stage'), /尚未运行/);
    await page.click('#settings summary');
    await page.fill('#variables','{"id":"A","id":"B"}');
    const count=calls.length;
    assert.equal(await run(false),400);
    assert.equal(calls.length,count);
    assert.ok(await page.isVisible('#notice'));
  });
});
