import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isWebPath, isWebRole, parseWebMarkdown as parse } from './web-parser.mjs';

const sample = readFileSync(new URL('./web-sample.md', import.meta.url), 'utf8');
const goto = { action:'goto', path:'/' };
const expect = { action:'assertUrl', path:'/' };
const check = { name:'首页', steps: [goto, expect] };
const fence = text => '\x60\x60\x60json\n' + text + '\n\x60\x60\x60';
const json = obj => fence(JSON.stringify(obj));
function invalid(source, line) {
  const { issues, cases } = parse(source);
  assert.deepEqual(cases, []);
  assert.ok(issues.length > 0);
  assert.ok(issues.every(i => Number.isInteger(i.line) && i.line > 0 && i.message));
  if (line) assert.equal(issues[0].line, line);
}

test('配套示例：中文步骤按顺序生成类型明确的操作', () => {
  assert.deepEqual(parse(sample), { issues:[], format:'markdown', cases:[{
    id:'web-1', name:'新增测试任务', steps:[
      goto,
      { action:'fill', locator:{ kind:'label', value:'测试任务' }, value:'示例任务' },
      { action:'click', locator:{ kind:'role', role:'button', value:'新增' } },
      { action:'assertText', locator:{ kind:'testId', value:'result' }, value:'示例任务' },
    ],
  }] });
});

test('多用例、换行符、英文命令、变量以及值内等号', () => {
  const src = '\uFEFF# 验证\r\n## 新增\r\n- goto /\r\n- fill label:Task name = id={{task_id}}' +
    '\r\n- click role:button:Add task\r\n- assertVisible text:Task list\r\n## 查询\r\n' +
    '打开 /tasks?page=1\r\n断言网址 /tasks?page=1';
  const result = parse(src);
  assert.deepEqual(result.issues, []);
  assert.equal(result.cases[0].steps[1].value, 'id={{task_id}}');
  assert.equal(result.cases[0].steps[2].locator.value, 'Add task');
  assert.equal(result.cases[0].steps[3].action, 'assertVisible');
  assert.equal(result.cases[1].id, 'web-2');
  assert.equal(result.cases[1].steps[1].path, '/tasks?page=1');
});

test('JSON 数组和 cases 对象均可解析；保留自定义编号', () => {
  const cases = [{...check, id:'TC-01'}, ...parse(sample).cases];
  for (const batch of [cases, {cases}]) {
    assert.deepEqual(parse('# 演示\n' + json(batch)), {cases, issues:[], format:'json'});
  }
});

test('未知行、模糊定位、代码块、错误结构和未闭合块都不会被略过', () => {
  invalid(sample + '按上面说的继续下一步', 8);
  invalid(sample.replace('role:button:新增','新增'), 6);
  invalid(sample.replace('role:button:新增','role:foo:新增'), 6);
  invalid(sample.replace('label:测试任务 = 示例任务','label:测试任务'), 5);
  invalid(sample.replace('testId:result = 示例任务','testId:result'), 7);
  invalid(sample + '## 第二条', 8);
  invalid(sample + '## 另一个\n打开 /\n点击 text:确认', 10);
  invalid(sample + json([check]));
  invalid(json([check]) + '\n- goto /');
  invalid('~~~js\nalert(1)\n~~~');
  invalid('~~~json\n[]');
  invalid(fence('{ bad }'));
  invalid(''); invalid(123);
});

test('不允许跳过导航或断言，也不能仅断言初始状态后点击无验证', () => {
  invalid('## A\n断言可见 text:首页', 2);
  invalid('## A\n打开 /', 2);
  invalid(sample + '点击 text:确认', 8);
  invalid(json([{name:'A', steps:[]}]));
});

test('JSON 字段、重复键、动作、定位器和变量严格校验', () => {
  for (const data of [null, [], {}, {cases:[check], script:'none'}, [null], [{...check, id:'../bad'}],
    [{...check, id:'a'}, {...check, id:'a'}], [{...check, script:'none'}]]) invalid(json(data));
  invalid(fence('[{"name":"A","na\\u006de":"B","steps":[{"action":"goto","path":"/"},{"action":"assertUrl","path":"/"}]}]'));
  for (const bad of [{action:'evaluate'}, {action:'click',locator:{kind:'css',value:'#id'}},
    {action:'click', locator:{kind:'role',value:'B'}}, {...goto, extra:true},
    {action:'click',locator:{kind:'label',value:'ok',role:'button'}},
    {action:'click',locator:{kind:'label',value:'{{task}}'}}, {action:'fill',locator:{kind:'label',value:'ok'},value:2}]) {
    invalid(json([{name:'测试', steps:[goto, bad, expect]}]));
  }
  for (const bad of ['{{}}','{{a-b}}','{{a.b}}','{{a','{{__proto__}}','{{constructor}}','{{{task}}}']) {
    invalid(sample.replace('示例任务', bad), 5);
  }
  invalid(sample.replace('result = 示例任务','result = {{a}}'), 7);
  assert.ok(isWebRole('button')); assert.ok(!isWebRole('unknown'));
});

test('拒绝跨域、协议、路径歧义、跳转和编码绕行；站内查询可用', () => {
  for (const bad of [null, '', 'https://other.test', '//other.test', '/\\evil', '/%5cevil', '/%2fevil',
    '/%252Fevil', '/a/..', '/%2e./b', '/a/./b', '/a#fragment', '/a b', '/a\nb', '/%00', '/%zz',
    '/<script>', '/javascript:alert(1)', '/?link=https%3A%2F%2Fother.test', '/?redirect=/a',
    '/?returnUrl=other.test', '/{{url}}']) {
    assert.ok(!isWebPath(bad), String(bad));
    invalid(json([{name:'A',steps:[{...goto,path:bad}, expect]}]));
    invalid(json([{name:'A',steps:[goto, {...expect,path:bad}]}]));
  }
  for (const good of ['/', '/任务/1', '/tasks?page=1&name=Hello%20world', '/static/task.html']) assert.ok(isWebPath(good));
});

test('批次、步骤和 UTF-8 字节限制；超限整批停下而非静默截断', () => {
  assert.equal(parse(json(Array(20).fill(check))).cases.length, 20);
  invalid(json(Array(21).fill(check)));
  assert.equal(parse('## A\n打开 /\n' + '断言网址 /\n'.repeat(29)).cases.length, 1);
  invalid('## A\n打开 /\n' + '断言网址 /\n'.repeat(30), 32);
  invalid(json([{name:'A',steps:[goto,...Array(30).fill(expect)]}]));
  const padding = 512 * 1024 - Buffer.byteLength(sample);
  assert.equal(parse(sample + ' '.repeat(padding)).cases.length, 1);
  invalid(sample + ' '.repeat(padding - 1) + '中', 1);
});
