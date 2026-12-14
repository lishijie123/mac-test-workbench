import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMarkdown } from './parser.mjs';

const basic = {method:'GET', path:'/health', expect:{status:200, json:{ok:true}}};
const fence = x => '```json\n' + JSON.stringify(x) + '\n```';
function rejects(md) {
  const r = parseMarkdown(md);
  assert.equal(r.cases.length, 0);
  assert.ok(r.issues.length && r.issues.every(i => i.line > 0 && i.message));
}
test('示例文档保留顺序、请求体、提取与引用', () => {
  const sample = readFileSync(new URL('sample.md', import.meta.url), 'utf8');
  const r = parseMarkdown('\uFEFF' + sample.replaceAll('\n', '\r\n'));
  assert.deepEqual(r.issues, []);
  assert.equal(r.format, 'markdown');
  assert.deepEqual(r.cases.map(c => c.path), ['/health', '/login', '/profile']);
  assert.equal(r.cases[0].name, '服务健康检查');
  assert.deepEqual(r.cases[0].expect.json, {ok:true});
  assert.deepEqual(r.cases[1].body, {username:'demo', password:'demo'});
  assert.deepEqual(r.cases[1].extract, {token:'data.token'});
  assert.equal(r.cases[2].headers.Authorization, 'Bearer {{token}}');
  assert.deepEqual(r.cases[2].expect.json, {'data.username':'demo'});
});
test('两种 JSON 集合格式与 Markdown 混排', () => {
  const r = parseMarkdown(fence([basic]) + '\n## GET /other\nExpected status: 404\n' + 
    '## 下一组\n' + fence({cases:[{...basic, id:'id3', name:'第三条'}]}));
  assert.deepEqual(r.issues, []);
  assert.equal(r.format, 'mixed');
  assert.deepEqual(r.cases.map(c=>c.id), ['case-1', 'case-2', 'id3']);
  assert.equal(r.cases[1].expect.status, 404);
  assert.equal(parseMarkdown(fence({cases:[basic]})).format, 'json');
});
test('常见英文、中文标签和内联 JSON', () => {
  const r = parseMarkdown([
    '# 新增', 'Method: post', 'URL: /items?key={{key}}', 'Headers: {"X-Id":"{{key}}"}',
    'Body: {"value":"echo example"}', 'Expected: HTTP 201', '响应包含：saved',
    'JSON 断言：{"$.data[0].ok":true}', 'Extract: {"item":"data.0.id"}',
  ].join('\n'));
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.cases[0].expect, {status:201, contains:'saved', json:{'data.0.ok':true}});
  assert.equal(r.cases[0].method,'POST');
});
test('Markdown 用例表中的断言及无效行定位', () => {
  const r = parseMarkdown([
    '|用例名称|方法|路径|状态码|JSON 断言|',
    '|:---|---|---|---:|---|',
    '|健康|GET|/health|200|`{"ok":true}`|',
    '|问题|GET|/oops|| |',
    '|拒绝|GET|/other|403| |',
  ].join('\n'));
  assert.deepEqual(r.cases.map(c => c.name), ['健康', '拒绝']);
  assert.deepEqual(r.cases[0].expect.json, {ok:true});
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].line, 4);
});
test('不默认填入缺失的 method / path / 状态，不静默忽略错误断言', () => {
  for (const md of ['', '## 空用例', '请求方式：GET\n状态码：200', '路径：/ok\n状态码：200',
    'GET /ok', 'GET /ok\n预期结果：成功', 'GET /ok\n状态码：200\n断言：foo',
    'GET /ok\n状态码：200\nJSON 断言：bad json', 'GET /ok\n状态码：200\n状态码：204',
    'GET /ok\n状态码：200\n请求头：', 'GET /ok\n状态码：200\n```json\n{}',
    fence([{...basic, expect:{status:'200'}}]), fence([{...basic, method:'TRACE'}]),
    fence([{...basic, expect:{status:200, script:'noop'}}]), fence([{...basic, body:{}}]),
  ]) rejects(md);
});
test('拒绝跨域、连接头及重定向规则', () => {
  for (const path of ['https://example.invalid/', '//example.invalid', '/\\example.invalid',
    '/%2fexample', '/a/../b', '/%2e%2e/', '/a#b', '/a%0d%0a', 'relative']) {
    rejects(fence([{...basic, path}]));
  }
  for (const headers of [{Host:'example.invalid'}, {'x-test':'a\nb'}, {Foo:'1',foo:'2'}, {'X-Forwarded-Host':'x'}]) {
    rejects(fence([{...basic, headers}]));
  }
  rejects(fence([{...basic, redirect:true}]));
});
test('文档脚本不执行，正文只作数据，拒绝危险对象字段', () => {
  rejects('```sh\nGET /ok\nstatus: 200\n```');
  rejects('```js\nglobalThis.parserSideEffect = true\n```');
  const body = {text:'globalThis.parserSideEffect = true'};
  const r = parseMarkdown(fence([{...basic, method:'POST', body}]));
  assert.deepEqual(r.cases[0].body, body);
  assert.equal(globalThis.parserSideEffect, undefined);
  rejects(fence([{...basic, method:'POST',body:JSON.parse('{"__proto__":{"polluted":true}}')}]));
  rejects(fence([{...basic, extract:{key:'data.constructor.x'}}]));
  assert.equal({}.polluted, undefined);
});
test('限制文件大小、批次数量及深度', () => {
  rejects('a'.repeat(512 * 1024+1));
  assert.equal(parseMarkdown(fence(Array(50).fill(basic))).cases.length, 50);
  rejects(fence(Array(51).fill(basic)));
  let body = {};
  for(let i=0;i<30;i++) body = {value:body};
  rejects(fence([{...basic, method:'POST', body}]));
});

test('不默许未知字段、自然语言步骤和缺少请求的章节，问题定位到原行', () => {
  const ok = '## 健康检查\n- 请求：GET /health\n- 预期状态码：200';
  for (const line of ['业务校验：ok 必须是 false', '业务断言：ok 必须为 true',
    'JSON 断言值：{"ok":true}', '响应内容：必须包含 true', 'ok 必须为 true',
    '1. 检查返回值', '任意其他列：secret']) {
    const r = parseMarkdown(ok + '\n- ' + line);
    assert.equal(r.issues[0].line, 4);
    assert.equal(r.cases.length, 0);
    assert.ok(!r.issues[0].message.includes('secret'));
  }
  for (const md of ['## 空用例\n' + ok, ok + '\n## 未测', '## 未测\n- 点击登录\n' + ok,
    ok + '\n## 第二条\n只有描述', ok + '\n### 业务断言\nok 应为 true',
    '业务校验：ok\n' + ok, '- 检查结果\n' + ok, ok + '\n响应包含：\n业务校验：ok']) {
    assert.ok(parseMarkdown(md).issues.length, md);
  }
});
test('未知表、重复列、空表、断行与额外校验表均阻断', () => {
  const ok = 'GET /ok\n状态码：200\n';
  const table = '|请求|状态码|\n|---|---|\n';
  for (const block of ['|字段|预期值|\n|---|---|\n|ok|false|',
    '|请求|业务断言|\n|---|---|\n|GET /ok|true|',
    '|请求|状态码|status|\n|---|---|---|\n|GET /ok|200||',
    table, table + '|GET /test|200|\n\n|GET /lost|404|']) {
    const r = parseMarkdown(ok + block);
    assert.ok(r.issues.length && r.issues.every(e => e.line >= 3), block);
  }
});
test('拒绝 JSON 重复键，包括嵌套对象、转义同名和集合包装', () => {
  for (const json of ['{"ok":false,"ok":true}', '{"ok":false,"\\u006fk":true}',
    '{"data":[{"ok":false,"ok":true}]}']) rejects('GET /ok\n状态码：200\nJSON 断言：' + json);
  rejects('```json\n{"cases":[],"cases":[' + JSON.stringify(basic) + ']}\n```');
  const r = parseMarkdown('GET /ok\n状态码：200\nJSON 断言：' +
    JSON.stringify({a:[{ok:true},{ok:false}], b:'"ok":true, {"ok":false}'}));
  assert.deepEqual(r.issues, []);
});
test('前言、分组、显式说明、仅状态码检查给出非阻断提示，原文不回显', () => {
  const r = parseMarkdown('# 回归测试\n这里是项目简介\n## 分组\n### 服务\n备注：secret\nGET /ok\n状态码：200');
  assert.deepEqual(r.issues, []);
  assert.equal(r.cases.length, 1);
  assert.deepEqual(r.notices.map(n => n.line), [2,5,6]);
  assert.ok(!JSON.stringify(r.notices).includes('secret'));
  assert.match(r.notices[2].message, /仅检查 HTTP/);
  assert.deepEqual(parseMarkdown('GET /ok\n状态码：200\n响应包含：ok').notices, []);
});

test('整型安全边界、科学计数法、嵌套数组和模板键：仅允许无损长 ID 字符串', () => {
  for (const raw of ['9007199254740992','-9007199254740993','9.007199254740993e15','1e400']) {
    rejects('POST /x\n状态码：200\n请求体：{"rows":[{"id":'+raw+'}]}');
    rejects('GET /x\n状态码：200\nJSON 断言：{"data.id":'+raw+'}');
    rejects('|请求|状态码|JSON 断言|\n|---|---|---|\n|GET /x|200|{"id":'+raw+'}|');
    rejects('~~~json\n[{"method":"POST","path":"/x","body":'+raw+',"expect":{"status":200}}]\n~~~');
  }
  rejects('POST /x\n状态码：200\n请求体：{"rows":[{"prefix-{{missing}}":true}]}');
  const valid = parseMarkdown('POST /x\n状态码：200\n请求体：{"id":"9007199254740993","n":[9007199254740991,-9007199254740991,1.23e-3]}');
  assert.deepEqual(valid.issues,[]);
  assert.deepEqual(valid.cases[0].body,{id:'9007199254740993',n:[Number.MAX_SAFE_INTEGER,Number.MIN_SAFE_INTEGER,0.00123]});
});

test('标题中的行内字段、约束或断言不能静默变成分组；原有字段小节仍可用', () => {
  for (const label of ['JSON 断言: {"ok":false}','**业务断言：** ok 必须为假','Expected: fail',
    '响应包含 失败','状态码 403','业务条件：size > 0','ok == false','提取变量：{"v":"id"}',
    '业务校验：ok 为假','业务校验 ok 非空','额外字段：模拟值','验证：ok 非空','请求方式：POST','响应内容：失败','字段断言 ok 为假',
    'ok: false','Authorization: Bearer example','X-Trace: placeholder','请求体: {"id":1}']) {
    const plan = parseMarkdown('## GET /a\n状态码: 200\n### '+label+'\n#### GET /b\n状态码: 200');
    assert.equal(plan.issues[0]?.line,3,label);
    assert.match(plan.issues[0].message,/标题/);
  }
  const valid=parseMarkdown('# 账户服务\n## GET /a?size=1\n状态码: 200\n### JSON 断言\n{"ok":false}');
  assert.deepEqual(valid.issues,[]);
  assert.equal(valid.cases[0].expect.json.ok,false);
});

test('描述性标题和分组允许含验证码、验证、校验、双断言和冒号，不改变实际 JSON 预期', () => {
  const request = '\n请求：GET /health\n预期状态码：200\nJSON 断言：{"ok":false}';
  for (const title of ['## 获取验证码','## 用户身份验证','## 查询用户：正常流程','# 接口验证',
    '## 双断言·只错第二条','## 校验登录状态','## 订单状态校验','## 获取验证码：正常流程']) {
    const plan = parseMarkdown(title + request);
    assert.deepEqual(plan.issues,[],title);
    assert.equal(plan.cases.length,1);
    assert.equal(plan.cases[0].name,title.replace(/^#+ /,''));
    assert.deepEqual(plan.cases[0].expect,{status:200,json:{ok:false}});
  }
  const group = parseMarkdown('# 接口验证\n## 查询用户：正常流程\n### 获取验证码' + request);
  assert.deepEqual(group.issues,[]);
  assert.equal(group.cases[0].expect.json.ok,false);
});
