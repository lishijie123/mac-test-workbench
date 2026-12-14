import { createServer } from 'node:http';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runCases } from './runner.mjs';
import { startFixture } from './fixture.mjs';

let fixture;
before(async () => { fixture = await startFixture({testRoutes: true}); });
after(async () => { await fixture?.close(); });
const run = (cases, opts = {}, onEvent) => runCases({ baseUrl: fixture.baseUrl, cases, ...opts }, onEvent);
const get = (path, extra = {}) => ({ id:'c', name:'检查', method:'GET', path, expect:{status:200}, ...extra });
const login = get('/login', {
  id:'login', method:'POST', body:{ username:'demo', password:'{{pwd}}' },
  extract:{token:'data.token'}, expect:{status:200, json:{ok:true}}
});
const profile = get('/profile', {
  id:'profile', headers:{Authorization:'Bearer {{token}}'},
  expect:{status:200, json:{'data.username':'demo'}}
});
const authorized = { allowWrite:true, variables:{pwd:'demo'} };

test('环回服务：按序执行并在断言后提取，不持久化或回显变量', async () => {
  const events = [];
  const cases = [get('/health'), login, profile];
  const snapshot = structuredClone(cases);
  const { results, summary } = await run(cases, authorized, e => events.push(e));
  assert.deepEqual(events, results);
  assert.deepEqual(cases, snapshot);
  assert.deepEqual(authorized.variables, {pwd:'demo'});
  assert.deepEqual(summary, {total:3,passed:3,failed:0,blocked:0,error:0});
  assert.deepEqual(results.map(r => r.httpStatus), [200,200,200]);
  assert.doesNotMatch(JSON.stringify(results), /demo|[a-f\d]{40}|Bearer /);
  assert.match(results[1].responsePreview, /••••/);
  assert.equal((await run([profile])).results[0].status, 'blocked');
});
test('默认只读，字符串 true 不能开启写操作', async () => {
  for (const allowWrite of [undefined, 'true']) {
    const {results} = await run(['POST','PUT','PATCH','DELETE'].map(method => get('/health', {method})), {allowWrite});
    assert.ok(results.every(r => r.status === 'blocked' && r.httpStatus === undefined));
  }
});
test('前置断言失败后不复用旧令牌，多字段提取必须全部成功', async () => {
  for (const item of [
    {...login, expect:{status:200,json:{ok:false}}},
    {...login, extract:{token:'data.token', unknown:'data.missing'}}
  ]) {
    const {results} = await run([item, profile], {allowWrite:true, variables:{pwd:'demo',token:'old-value'}});
    assert.equal(results[0].status, 'failed');
    assert.equal(results[0].httpStatus, 200);
    assert.equal(results[1].status, 'blocked');
    assert.equal(results[1].httpStatus, undefined);
    assert.match(results[1].message, /缺少变量/);
  }
});
test('状态码与 JSON 值严格检查，401 也能是正确预期', async () => {
  const {results} = await run([
    get('/profile', { expect:{status:401, json:{ok:false}} }),
    get('/health', {expect:{status:200, json:{ok:'true'}}}),
    get('/health', {expect:{status:400}}),
    get('/text', {expect:{status:200, contains:'ready'}}),
    get('/text', {expect:{status:200, json:{ok:true}}}),
  ]);
  assert.deepEqual(results.map(r => r.status), ['passed','failed','failed','passed','failed']);
  assert.doesNotMatch(JSON.stringify(results), /secret-text/);
});
test('只接受单一来源和合法的相对路径，拒绝重定向', async () => {
  for (const baseUrl of ['file:///tmp', 'http://a:b@127.0.0.1', fixture.baseUrl + '/a', fixture.baseUrl + '?x', fixture.baseUrl + '#']) {
    assert.equal((await run([get('/health')], {baseUrl})).results[0].status, 'blocked');
  }
  const paths = ['//127.0.0.1', fixture.baseUrl + '/health', 'health', '/\\127.0.0.1', '/a/../b', '/%2e%2e/a', '/%2f/abc', '/a#b', '/{{segment}}'];
  const {results} = await run(paths.map(p => get(p)), {variables:{segment:'..'}});
  assert.ok(results.every(r => r.status === 'blocked' && !r.httpStatus));
  const redirect = (await run([get('/redirect')])).results[0];
  assert.equal(redirect.status, 'blocked');
  assert.equal(redirect.httpStatus, 302);
});
test('拒绝危险请求头、无效字段路径和未绑定变量', async () => {
  const cases = [
    ...['Host','Content-Length','Transfer-Encoding','X-HTTP-Method-Override','Proxy-Authorization','X-Forwarded-Host']
      .map(k => get('/health', {headers:{[k]:'unexpected'}})),
    get('/health', {headers:{'X-Value':'a\r\nb'}}),
    get('/health', {extract:{x:'constructor.name'}}),
    get('/health', {expect:{status:200,json:{'__proto__.a':true}}}),
    get('/health', {expect:{status:200,contains:'{{unknown}}'}}),
    get('/health', {headers:{Authorization:'{{unknown}}'}}),
    get('/health', {method:'GET',body:{}}),
  ];
  const {results} = await run(cases);
  assert.ok(results.every(r => r.status === 'blocked' && !r.httpStatus));
});
test('JSON 数组、查询编码、模板和正文脱敏', async () => {
  const {results} = await run([
    get('/echo?q={{key}}&note=private-text', {
      headers:{'X-Value':'{{key}}', Cookie:'name=private-cookie'},
      expect:{status:200,json:{'nested[0].ok':true,secretEcho:'{{key}}',url:'/echo?q=confidential%26value&note=private-text'}}
    }),
    get('/echo', {expect:{status:200,json:{password:'wrong-password'}}})
  ], {variables:{key:'confidential&value'}});
  assert.deepEqual(results.map(r => r.status), ['passed','failed']);
  assert.doesNotMatch(JSON.stringify(results), /never-print|confidential|private-text|private-cookie|wrong-password/);
});
test('超时覆盖响应流，超长响应被限制', async () => {
  const slow = (await run([get('/slow')], {timeoutMs:80})).results[0];
  assert.equal(slow.status, 'error');
  assert.match(slow.message, /超时/);
  const large = (await run([get('/large')])).results[0];
  assert.equal(large.status, 'error');
  assert.match(large.message, /1 MiB/);
});
test('超出批次限制整批拒绝；提前取消时不发请求', async () => {
  await assert.rejects(run(Array(51).fill(get('/health'))), /50/);
  const {results} = await run([get('/health')], {signal:AbortSignal.abort()});
  assert.equal(results[0].status, 'blocked');
  assert.equal(results[0].httpStatus, undefined);
});

test('授权写批次：后置变量缺静态来源时，前置 GET 和 POST 都不发送', async t => {
  const received = [];
  const server = createServer((req,res) => {
    received.push(req.method);
    res.writeHead(200, {'content-type':'application/json'}).end('{"ok":true}');
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const write = get('/write', {method:'POST', body:{value:'test'}});
  const refs = [
    get('/items/{{missing}}'), get('/search?q={{missing}}'),
    get('/next',{headers:{'X-Var':'{{ missing }}'}}),
    {...write,body:{rows:[{value:'{{missing}}'}]}},
    get('/next',{expect:{status:200,json:{ok:'{{missing}}'}}}),
    get('/next',{expect:{status:200,contains:'value:{{missing}}'}}),
    get('/next',{headers:{'X-Var':'{{ missing }}'},extract:{missing:'ok'}}),
  ];
  for (const ref of refs) {
    const selection = [get('/health'),write,ref,get('/late',{extract:{missing:'ok'}})];
    const {results,summary} = await run(selection,{baseUrl,allowWrite:true,variables:{missing:''}});
    assert.equal(summary.blocked,selection.length);
    assert.ok(results.every(r=>r.httpStatus === undefined && /整批未发送.*第 3 条.*缺少变量 missing/.test(r.message)));
  }
  assert.deepEqual(received,[]);
  const control = await run([write,refs[0]], {baseUrl,allowWrite:true,variables:{missing:0}});
  assert.equal(control.summary.passed,2);
  assert.deepEqual(received,['POST','GET']);
});

test('纯只读批次和未授权写入保留逐项结果，不受写入预检影响', async () => {
  const readonly = await run([get('/health'),profile],{allowWrite:true});
  assert.deepEqual(readonly.results.map(r=>r.status),['passed','blocked']);
  const denied = await run([get('/health'),login,profile],{allowWrite:false,variables:{pwd:'demo'}});
  assert.deepEqual(denied.results.map(r=>r.status),['passed','blocked','blocked']);
});
