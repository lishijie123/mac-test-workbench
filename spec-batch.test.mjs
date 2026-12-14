import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseSpecBatch } from './spec-batch.mjs';
import { parseMarkdown } from './parser.mjs';
import { runCases } from './runner.mjs';

const sample = readFileSync(new URL('spec-sample.md', import.meta.url),'utf8').trimEnd();
const document = (markdown=sample, name='接口.md') => ({name,markdown});
const login = sample.replace('登录 | 否','登录 | 是').replace('region=local','region=example-only');
const simple = sample.slice(sample.indexOf('\n')+1);
const options = (spec, extra={}) => ({id:spec.id,status:200,checks:spec.suggestions,...extra});
const draft = markdown => parseSpecBatch([document(markdown)]);
function rejected(docs, selected) {
  const plan=parseSpecBatch(docs, selected);
  assert.deepEqual(plan.cases,[]);
  assert.ok(plan.issues.length>0);
  assert.ok(plan.issues.every(row=>row.line>0 && row.message));
  return plan.issues[0];
}

test('九行说明只建议八条唯一结构检查；未选择及未定位不计为执行', () => {
  const nine=login.split('\n').slice(0,11).concat([
    '| ok | boolean | 状态 |',
    '| box | object | 包裹 |',
    '| --count | int | 数量 |',
    '| --code | string | 编号 |',
    '| --cost | number | 价格 |',
    '| --items | array | 物品 |',
    '| --open | bool | 开启 |',
    '| --name | string | 名称 |',
    '| --unknown | string | 备注 |',
    '| 响应示例 | {"ok":true,"box":{"count":2,"code":"9007199254740993","cost":2.4,"items":[],"open":false,"name":"sample-only"}} |'
  ]).join('\n');
  const docs=[document(nine)];
  const plan=parseSpecBatch(docs);
  assert.equal(plan.format,'spec-batch');
  assert.deepEqual(plan.issues,[]);assert.deepEqual(plan.cases,[]);
  const [spec]=plan.specs;
  assert.equal(spec.fields.length,9);assert.equal(spec.fields.at(-1).path,'');
  assert.equal(spec.suggestions.length,8);
  assert.ok(spec.suggestions.every(c=>c.kind==='type' && !Object.hasOwn(c,'value')));
  assert.deepEqual(spec.suggestions[2],{line:14,path:'box.count',kind:'type'});
  assert.doesNotMatch(JSON.stringify(plan),/test\.invalid|prod\.invalid|example-only|sample-only|900719925/);
  assert.match(JSON.stringify(plan.notices),/必填性/);
  const firstTwo=options(spec,{auth:'bearer',checks:spec.suggestions.slice(0,2)});
  const ready=parseSpecBatch(docs,[firstTwo]);
  assert.deepEqual(ready.issues,[]);
  assert.deepEqual(ready.cases[0].expect.rules.map(r=>r.path),['ok','box']);
  assert.equal(ready.specs[0].fields.length,9);
  assert.equal(ready.cases[0].status,undefined);
});

test('多表、多文件保留原行号与稳定顺序；仅选择中间项不会重排变量或凭据', () => {
  const prefix='\uFEFF\n'+sample+'\n\n---\n\n';
  const docs=[document((prefix+login).replaceAll('\n','\r\n'),'甲.md'),document(simple,'乙.md')];
  const plan=parseSpecBatch(docs);
  assert.deepEqual(plan.issues,[]);
  const offset=prefix.split('\n').length-1;
  assert.deepEqual(plan.specs.map(s=>[s.id,s.source,s.sourceIndex,s.line,s.fields[0].line]),[
    ['spec-1','甲.md',0,5,13],['spec-2','甲.md',0,offset+4,offset+12],['spec-3','乙.md',1,3,11]
  ]);
  const second=plan.specs[1];
  const confirmed=options(second,{auth:'header',header:'X-Example'});
  const result=parseSpecBatch(docs,[confirmed]);
  assert.deepEqual(result.issues,[]);assert.equal(result.specs.length,3);
  assert.deepEqual(result.cases.map(c=>c.id),['spec-2']);
  const [item]=result.cases;
  assert.equal(item.path,'/health?region={{spec2Query0}}');
  assert.equal(item.headers['X-Example'],'{{spec2Credential}}');
  assert.equal(item.expect.rules[0].line,offset+12);
  assert.deepEqual(second.queryKeys,['spec2Query0']);assert.equal(second.credentialKey,'spec2Credential');
  assert.equal(plan.specs[0].credentialKey,null);
  assert.equal(rejected(docs,[{...confirmed,checks:[{line:12,path:'ok',kind:'exists'}]}]).id,'spec-2');
});

test('每次只允许独立表：表前、表中、表间、标题、表后的约束和额外内容不会被裁掉', () => {
  for (const bad of [
    '业务断言：ok 必须为真\n'+sample,'# 多余标题\n'+sample,
    sample.replace('是否登录','响应内容'),'~~~\n'+sample+'\n~~~',
    sample+'\n## JSON 断言：{"ok":false}\n'+simple,
    sample+'\n## GET /another\n'+simple,
    simple+'\n## **状态码 404**\n'+simple,
    simple+'\n## **GET /other**\n'+simple,
    simple+'\n## **业务断言 ok 非空**\n'+simple,
    simple+'\n## \x60GET /other\x60\n'+simple,
    simple+'\n## __业务断言 ok 为假__\n'+simple,
    sample+'\n---\n额外要求：数量应大于 0\n'+sample,
    sample+'\n### 未归属\n'+sample,
    sample+'\n| 业务校验 | ok 必须为真 |',
    sample+'\nGET /other\n状态码：200',sample+'\n| 地址 | 不完整 |',
    sample.replace('HTTP/GET','POST'),sample.replace('/health','https://remote.invalid'),
    sample.replace('服务就绪标记','成功条件：code > 0')
  ]) rejected([document(bad)]);
  const first = sample+'\n'+sample+'\n';
  const combined = [document(sample,'甲.md'),document(first+'预期：应失败','乙.md')];
  const issue = rejected(combined,[options(draft(sample).specs[0])]);
  assert.deepEqual([issue.source,issue.sourceIndex,issue.line],['乙.md',1,first.split('\n').length]);
  for (const title of ['获取验证码','用户身份验证','查询用户：正常流程','订单状态校验']) {
    const p=draft('## '+title+'\n'+simple);
    assert.deepEqual(p.issues,[]);assert.equal(p.specs[0].name,title);
  }
});

test('同名字段、数组和不可寻址子树均不猜路径；允许用户手动确认存在检查', () => {
  for (const replacement of ['{"ok":true,"rows":[{"ok":false}]}','{"ok":true,"a.b":{"ok":false}}',
    '{"rows":[{"ok":true}]}','{"a":{"ok":true},"b":{"ok":false}}']) {
    const p=draft(sample.replace('{"ok":true}',replacement));
    assert.deepEqual(p.issues,[]);assert.deepEqual(p.specs[0].suggestions,[]);
    assert.equal(p.specs[0].fields[0].path,'');
  }
  const repeated=sample.replace('| 响应示例 |','| ok | boolean | 另一字段 |\n| 响应示例 |');
  const [spec]=draft(repeated).specs;
  assert.deepEqual(spec.suggestions,[]);
  const ready=parseSpecBatch([document(repeated)],[options(spec,{checks:[{line:13,path:'other.ok',kind:'exists'}]})]);
  assert.deepEqual(ready.issues,[]);assert.equal(ready.cases[0].expect.rules.length,1);
  assert.equal(ready.cases[0].expect.rules[0].path,'other.ok');
});

test('未选中的坏表也阻断整批；长整数和 Unicode 重复键拒绝，字符串 ID 保真', () => {
  const first=options(draft(sample).specs[0]);
  for (const bad of ['{"ok":false,"\\u006fk":true}','{"id":18446744073709551615}','{"rows":[1e400]}']) {
    const err=rejected([document(sample),document(sample.replace('{"ok":true}',bad),'坏表.md')],[first]);
    assert.equal(err.line,13);assert.equal(err.source,'坏表.md');
    assert.match(err.message,/安全范围|重复字段/);
  }
  const numberDoc=sample.replace('boolean','number');
  const check={line:12,path:'ok',kind:'equals',value:'9007199254740993'};
  assert.match(rejected([document(numberDoc)],[{...first,checks:[check]}]).message,/长 ID/);
  const stringDoc=sample.replace('boolean','string');
  const confirmed=parseSpecBatch([document(stringDoc)],[{...first,checks:[check]}]);
  assert.equal(confirmed.cases[0].expect.rules[0].value,check.value);
});

test('拒绝乱序、未知选项、无状态、未选检查、登录方式缺失和重复登录配置', () => {
  const docs=[document(sample+'\n'+login)];
  const [one,two]=parseSpecBatch(docs).specs;
  const a=options(one), b=options(two,{auth:'bearer'});
  for (const bad of [[],null,{},[a,a],[b,a],[{...a,id:'spec-3'}],[{...a,id:'spec-01'}],
    [a,{...b,status:undefined}],[a,{...b,checks:[]}],[a,{...b,extra:'x'}],
    [a,options(two)],[a,{...b,header:'X-Conflicting'}],[{...a,auth:'bearer'}],
    [a,{...b,auth:'header',header:'__proto__'}],[a,{...b,auth:'header',header:'Host'}]]) rejected(docs,bad);
  assert.deepEqual(parseSpecBatch(docs,[a,b]).cases.map(c=>c.id),['spec-1','spec-2']);
});

test('50 张表与 512 KiB 上限、文件名防错，标准用例和旧版单表独立可用', () => {
  const all=Array(50).fill(sample);
  const p=draft(all.join('\n'));assert.deepEqual(p.issues,[]);assert.equal(p.specs.length,50);
  const last=parseSpecBatch([document(all.join('\n'))],[options(p.specs.at(-1))]);
  assert.equal(last.cases[0].id,'spec-50');
  rejected([document([...all,sample].join('\n'))]);rejected(Array(51).fill(document()));
  rejected([document(all.join('\n')),document(sample,'另一份.md')]);
  rejected([document(sample),document('汉'.repeat(175000),'大.md')]);
  rejected([document(sample,'../private.md')]);rejected([]);rejected([document('')]);
  const basic='GET /health\n状态码：200';
  rejected([document(basic)]);assert.equal(parseMarkdown(basic).cases.length,1);
  assert.match(parseMarkdown(sample).issues[0].message,/待补充/);
  const ready=parseMarkdown(sample,{status:200,checks:[{line:12,path:'ok',kind:'type'}]});
  assert.equal(ready.cases[0].path,'/health?region={{specQuery0}}');
});

test('合成本机实跑：同名参数和登录凭据逐卡隔离，未选卡零请求，前真后假不误报', async t => {
  const seen=[];
  const server=createServer((req,res)=>{
    seen.push([req.method,req.url,req.headers.authorization,req.headers['x-example']]);
    res.end('{"ok":true}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const docs=[document(login+'\n'+sample+'\n'+login)];
  const [one,,three]=parseSpecBatch(docs).specs;
  const plan=parseSpecBatch(docs,[
    options(one,{auth:'bearer'}),options(three,{auth:'header',header:'X-Example',
      checks:[{...three.suggestions[0],kind:'equals',value:'false'}]})
  ]);
  assert.deepEqual(plan.issues,[]);
  const {results}=await runCases({baseUrl:'http://127.0.0.1:'+server.address().port,cases:plan.cases,
    variables:{spec1Query0:'one&two',spec1Credential:'dummy-first',spec3Query0:'three',spec3Credential:'dummy-third'}});
  assert.deepEqual(seen,[['GET','/health?region=one%26two','Bearer dummy-first',undefined],
    ['GET','/health?region=three',undefined,'dummy-third']]);
  assert.deepEqual(results.map(r=>[r.id,r.status]),[['spec-1','passed'],['spec-3','failed']]);
  assert.doesNotMatch(JSON.stringify(results),/dummy-|one%26two/);
});

test('说明和备注中的显式值、非空或比较约束不能被类型检查替代；验证码和查询示例无需误拒', () => {
  const selected=[options(draft(sample).specs[0])];
  for (const requirement of ['ok=false','不能为空','固定为 false','ok 为 true 才算成功','结果不能为 null','需为0',
    '数量大于零','code = 0','验证码不能为 null']) {
    const field=rejected([document(sample.replace('服务就绪标记',requirement))],selected);
    assert.equal(field.line,12);
    const note=rejected([document(sample.replace('只用于本机演示。',requirement))],selected);
    assert.equal(note.line,14);
  }
  const valid=sample.replace('服务就绪标记','登录验证码').replace('region=local','region=0');
  const result=parseSpecBatch([document(valid)],selected);
  assert.deepEqual(result.issues,[]);
  assert.equal(result.cases[0].path,'/health?region={{spec1Query0}}');
});
