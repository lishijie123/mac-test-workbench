import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startWorkbench } from './workbench.mjs';

const navigation = {
  'Sec-Fetch-Site':'same-site', 'Sec-Fetch-Mode':'navigate', 'Sec-Fetch-Dest':'document',
};
const request = (url, headers) => new Promise((resolve, reject) => {
  get(url, {headers}, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});

test('一个入口，两张卡片可经浏览器同站跨端口跳转；示例通过各自预览端点', async t => {
  const app = await startWorkbench({port:0});
  t.after(app.close);
  const home = await fetch(app.url), html = await home.text();
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(html, /原生 App 测试尚未开放/);
  assert.equal(new Set([app.url,app.apiUrl,app.webUrl]).size, 3);
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(m=>m[1]), [app.apiUrl+'/',app.webUrl+'/']);
  for (const [url, type, count] of [[app.apiUrl,'md',3],[app.webUrl,'web',1]]) {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(await request(url, navigation), 200);
    const config = await (await fetch(url+'/api/config')).json();
    assert.deepEqual(config.targets, []);
    assert.equal(html.includes(config.secret), false);
    assert.match(config.demo, /^http:\/\/127\.0\.0\.1:\d+$/);
    const plan = await (await fetch(url+'/api/parse', {
      method:'POST', headers:{Origin:url, 'Content-Type':'application/json', ['x-'+type+'-session']:config.secret},
      body:JSON.stringify({markdown:config.sample}),
    })).json();
    assert.deepEqual(plan.issues, []);
    assert.equal(plan.cases.length, count);
  }
  await app.close();
  await Promise.all([app.url,app.apiUrl,app.webUrl].map(url => assert.rejects(request(url))));
});

test('入口不信任外站、错误主机或非首页路径，页面不透露测试地址', async t => {
  const target = 'https://qa.example.invalid';
  const app = await startWorkbench({port:0,targets:[target, target+'/']});
  t.after(app.close);
  for (const h of [{Host:'example.invalid'}, {Origin:'null'}, {Origin:'http://localhost'}, navigation]) {
    assert.equal(await request(app.url,h),403);
  }
  assert.equal(await request(app.url,{Origin:app.url}),200);
  for (const path of ['/api/config','/web-server.mjs','/index.html','/?file=sample.md']) {
    assert.equal(await request(app.url + path),404);
  }
  assert.equal((await fetch(app.url,{method:'POST'})).status,404);
  assert.equal((await (await fetch(app.url)).text()).includes(target),false);
  for (const url of [app.apiUrl,app.webUrl]) {
    const config = await (await fetch(url+'/api/config')).json();
    assert.deepEqual(config.targets,[target]);
  }
  await assert.rejects(startWorkbench({port:Number(new URL(app.url).port)}),{code:'EADDRINUSE'});
  for (const invalid of ['file:///x', 'https://name:pw@example.invalid', 'https://example.invalid/path']) {
    await assert.rejects(startWorkbench({port:0,targets:[invalid]}), /--target/);
  }
});

test('停止平台中断挂起的 API 批次，不继续发送下一条请求', {timeout:5000}, async t => {
  const sent = [];
  let first;
  const arrived = new Promise(resolve=>{first=resolve;});
  const target = createServer((req, res) => {sent.push(req.url);first(res);});
  target.listen(0,'127.0.0.1');
  await once(target,'listening');
  t.after(() => {target.close();target.closeAllConnections();});
  const baseUrl = 'http://127.0.0.1:' + target.address().port;
  const app = await startWorkbench({port:0,targets:[baseUrl]});
  t.after(app.close);
  const {sample,secret} = await (await fetch(app.apiUrl+'/api/config')).json();
  const response = await fetch(app.apiUrl+'/api/run', {
    method:'POST',headers:{Origin:app.apiUrl,'Content-Type':'application/json','x-md-session':secret},
    body:JSON.stringify({markdown:sample,baseUrl,selection:[0,1],authorized:true,allowWrite:true,timeoutMs:10000}),
  });
  assert.equal(response.status,200);
  const consume = response.text().catch(()=>null);
  const res = await arrived;
  const closed = once(res,'close');
  await app.close();
  await closed;
  await consume;
  await delay(350);
  assert.deepEqual(sent, ['/health']);
});

test('缺少网页模块时入口明确降级，接口模块仍可用', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'test-workbench-'));
  const entry = join(tmp, 'workbench.mjs');
  t.after(() => rm(tmp, {recursive:true, force:true}));
  for (const file of ['workbench.mjs','server.mjs','runner.mjs','parser.mjs','spec.mjs','project-config.mjs','spec-batch.mjs','scenario-plan.mjs','scenario-server.mjs','draft-plan.mjs','smart-plan.mjs','smart-server.mjs','fixture.mjs','guided.html','index.html','sample.md']) {
    await copyFile(new URL(file,import.meta.url), join(tmp,file));
  }
  const {startWorkbench: launch} = await import(pathToFileURL(entry));
  const app = await launch({port:0});
  try {
    assert.equal(app.webUrl, undefined);
    const html = await (await fetch(app.url)).text();
    assert.match(html,/启动失败/);
    assert.doesNotMatch(html,/打开网页测试/);
    assert.equal(await request(app.apiUrl, navigation), 200);
  } finally { await app.close(); }
});

test('命令行启动与 Ctrl+C 关闭入口、两个模块及各自演示服务', {timeout:9000}, async t => {
  const proc = spawn(process.execPath,[fileURLToPath(new URL('./workbench.mjs', import.meta.url)),'--port','0'],
    {stdio:['ignore','pipe','pipe']});
  t.after(()=>{ if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGTERM'); });
  const exited = once(proc,'exit');
  const [output] = await once(proc.stdout,'data');
  const url = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(url);
  const html = await (await fetch(url)).text();
  const modules = [...html.matchAll(/href="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(modules.length,2);
  const demos = await Promise.all(modules.map(async x => (await (await fetch(x+'api/config')).json()).demo));
  proc.kill('SIGINT');
  assert.deepEqual(await exited,[0,null]);
  for (const dest of [url,...modules,...demos]) await assert.rejects(request(dest));
});
