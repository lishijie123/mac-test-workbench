import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseScenarioPlan} from './scenario-plan.mjs';
import {parseSpecBatch} from './spec-batch.mjs';
import {parseMarkdown} from './parser.mjs';

// 纯合成目录规格：状态码为文本，另有两个整数开关；示例不是成功契约。
const doc=[
  '# 目录条目状态',
  '| 地址 | 本机模拟 |',
  '|---|---|',
  '| 接口地址 | /catalog/check |',
  '| 请求方式 | HTTP/GET |',
  '| 是否登录 | 是 |',
  '| 入参示例 | url?item=example-only |',
  '| 响应参数 | 参数名称 | 参数类型 | 参数说明 |',
  '| status | String | 状态码401 = 未登录 |',
  '| data | object | 条目 |',
  '| --visibility | Integer | 可见状态：0=隐藏，1=展示； |',
  '| --starred | int | 是否在收藏列表0 = 否 1=是 |',
  '| 响应示例 | {"status":"1","data":{"visibility":1,"starred":0,"note":"unrelated-example"}} |'
].join('\n');
const docs=[{name:'目录.md',markdown:doc}];
const planFor=(markdown, options)=>parseScenarioPlan([{name:'目录.md',markdown}],options);
const anonymous={id:'scenario-1',confirmed:true,status:200};
const confirm=(n,overrides={})=>({id:'scenario-'+n,confirmed:true,status:200,
  identity:'identity-'+n,auth:'bearer',exampleConfirmed:true,...overrides});
const bad=(options, source=doc)=>{
  const plan=planFor(source,options);
  assert.ok(plan.issues.length && plan.issues[0].message);
  assert.deepEqual(plan.cases,[]);
  return plan.issues[0];
};

test('零配置：明确 5 项、示例 1 项，保留来源和类型，不选 HTTP，不猜测试身份或查询值',()=>{
  const p=parseScenarioPlan(docs);
  assert.deepEqual(p.issues,[]);assert.deepEqual(p.manual,[]);assert.deepEqual(p.cases,[]);
  assert.equal(p.format,'scenario-plan');
  assert.deepEqual(p.scenarios.map(s=>[s.role,s.line,s.fieldLine,s.origin,s.field.path,s.field.type,s.field.expected]),[
    ['anonymous',9,9,'explicit','status','string','401'],
    ['success',13,9,'example','status','string','1'],
    ['enum',11,11,'explicit','data.visibility','integer',0],
    ['enum',11,11,'explicit','data.visibility','integer',1],
    ['enum',12,12,'explicit','data.starred','integer',0],
    ['enum',12,12,'explicit','data.starred','integer',1]
  ]);
  assert.deepEqual(p.scenarios.map(s=>s.requiredTags),[[],[],['data.visibility=0'],['data.visibility=1'],['data.starred=0'],['data.starred=1']]);
  for (const [i,s] of p.scenarios.entries()) {
    assert.equal(s.source,'目录.md');assert.equal(s.sourceIndex,0);assert.equal(s.specId,'spec-1');
    assert.equal(s.id,'scenario-'+(i+1));assert.equal(s.method,'GET');
    assert.equal(s.status,null);assert.ok(s.missing.length>0);
    assert.deepEqual(s.query,['item']);assert.deepEqual(s.queryKeys,['scenario'+(i+1)+'Query0']);
    assert.equal(s.login,i!==0);assert.equal(s.authMode,i?'identity':'none');
    assert.equal(s.credentialKey,i?'scenario'+(i+1)+'Credential':null);
  }
  assert.doesNotMatch(JSON.stringify(p),/example-only|unrelated-example/);
});

test('仅匿名检查可独立就绪：业务字符串 401 不是 HTTP 401，不能注入认证信息',()=>{
  const p=parseScenarioPlan(docs,[anonymous]);
  assert.deepEqual(p.issues,[]);assert.equal(p.scenarios.length,6);
  const [c]=p.cases;
  assert.equal(c.expect.status,200);assert.equal(c.expect.rules[0].value,'401');
  assert.equal(c.path,'/catalog/check?item={{scenario1Query0}}');
  assert.deepEqual(Object.keys(c.headers),[]);
  for(const extra of [{identity:'other'},{auth:'bearer'},{header:'X-Test'},{status:undefined},{status:'401'},
    {confirmed:false},{value:'401'},{method:'POST'},{query:['other']},{exampleConfirmed:true}]) bad([{...anonymous,...extra}]);
});

test('示例值与依赖它的登录枚举都要另行确认，禁止伪造预期、混用身份及危险登录头',()=>{
  for (const n of [2,3,4,5,6]) {
    for (const extra of [{exampleConfirmed:false},{exampleConfirmed:undefined},{confirmed:'true'},
      {identity:''},{identity:null},{auth:'none'},{auth:'header',header:'__proto__'},
      {header:'X-Other'},{field:{path:'data.other',expected:'x'}},{status:0}]) {
      const issue=bad([anonymous,confirm(n,extra)]);
      assert.equal(issue.id,'scenario-'+n);
    }
  }
  for(const malformed of [null,[],[{}],[anonymous,anonymous],[confirm(3),confirm(2)],[confirm(7)]]) bad(malformed);
  const p=parseScenarioPlan(docs,[confirm(2),confirm(5,{auth:'header',header:'X-Test'})]);
  assert.deepEqual(p.issues,[]);assert.deepEqual(p.cases.map(c=>c.id),['scenario-2','scenario-5']);
  assert.equal(p.cases[0].headers.Authorization,'Bearer {{scenario2Credential}}');
  assert.equal(p.cases[1].headers['X-Test'],'{{scenario5Credential}}');
  assert.equal(p.cases[0].expect.rules[0].value,'1');
  assert.deepEqual(p.cases[1].expect.rules,[{kind:'equals',path:'data.starred',line:12,value:0}]);
  assert.doesNotMatch(JSON.stringify(p),/identity-5|identity-2/);
});

test('文档明确成功时不重复示例；未解释的失败码、重复值、未知或类型不符均不能冒充成功',()=>{
  const explicit=doc.replace('401 = 未登录','401=未登录，1=成功');
  const verified=planFor(explicit,[{id:'scenario-3',identity:'first',auth:'bearer',confirmed:true,status:200}]);
  assert.deepEqual(verified.issues,[]);
  assert.equal(verified.scenarios.length,6);
  assert.ok(verified.scenarios.every(s=>s.origin==='explicit'));
  assert.equal(verified.scenarios[1].role,'success');
  assert.equal(verified.scenarios[1].field.expected,'1');
  assert.equal(verified.scenarios[1].line,9);
  for (const source of [
    doc.replace('401 = 未登录','401=未登录，403=无权限'),
    doc.replace('401 = 未登录','401=未登录，1=成功，2=正常'),
    doc.replace('"status":"1"','"status":"401"'),doc.replace('"status":"1"','"status":1'),
    doc.replace('"status":"1"','"status":{"toString":1}')
  ]) {
    const plan=planFor(source);
    assert.deepEqual(plan.scenarios.map(s=>s.role),['anonymous']);
    assert.ok(plan.manual.length);
    bad([confirm(2)],source);
  }
  for (const source of [
    doc.replace('401 = 未登录','401=未登录，401=成功'),
    doc.replace('401 = 未登录','可能401=未登录'),
    doc.replace('状态码401 = 未登录','HTTP 401 未登录'),
    doc.replace('"data":','"another":{"status":"9"},"data":'),
    doc.replace('url?item','url?token'),doc.replace('登录 | 是','登录 | 否')
  ]) {
    const plan=planFor(source);
    assert.deepEqual(plan.scenarios,[]);assert.ok(plan.manual.length);
  }
});

test('未定位、非业务字段写未登录、数字范围及无效枚举留在人工核对，不编造边界',()=>{
  const missing=planFor(doc.replace('| 响应示例 |','| --optional | int | 是否可用0=否 1=是 |\n| 响应示例 |'));
  assert.equal(missing.scenarios.length,6);
  assert.equal(missing.manual.length,1);assert.equal(missing.manual[0].line,13);
  for (const text of ['状态：0=未登录，1=已登录','状态 0=是，1=是','状态 0=是，0=否',
    '状态：0=否，1=是，2=待定','可能 0=否 1=是','状态从0到1','仅示例：0=否 1=是']) {
    const plan=planFor(doc.replace('可见状态：0=隐藏，1=展示；',text));
    assert.equal(plan.scenarios.length,4,text);
    assert.equal(plan.scenarios.filter(s=>s.role==='anonymous').length,1);
    assert.equal(plan.manual[0].line,11);
  }
});

test('多规格同名相反语义的前置标签、来源行、变量分别隔离，按原编号选取',()=>{
  const opposite=doc.replace('0=隐藏，1=展示','0=展示，1=隐藏');
  const sources=[{name:'甲.md',markdown:doc+'\n---\n'+opposite},{name:'乙.md',markdown:doc}];
  const p=parseScenarioPlan(sources,[confirm(9),confirm(15)]);
  assert.deepEqual(p.issues,[]);
  assert.equal(p.scenarios.length,18);
  assert.deepEqual(p.scenarios.filter(s=>s.field.expected===0 && s.field.path==='data.visibility')
    .map(s=>[s.sourceIndex,s.line,...s.requiredTags]),[
      [0,11,'spec-1:data.visibility=0'],[0,25,'spec-2:data.visibility=0'],[1,11,'spec-3:data.visibility=0']
    ]);
  assert.equal(p.cases[0].headers.Authorization,'Bearer {{scenario9Credential}}');
  assert.equal(p.cases[1].path,'/catalog/check?item={{scenario15Query0}}');
});

test('原文重解析：越界整数、重复键、多表歧义、未知条件或写请求一处错误整批不生成',()=>{
  for (const source of [doc.replace('"visibility":1','"visibility":9007199254740993'),
    doc.replace('"starred":0','"starred":0,"starred":1'),doc.replace('HTTP/GET','HTTP/POST'),
    doc.replace('/catalog/check','https://test.invalid/other'),doc+'\n### 预期：成功',
    doc.replace('可见状态','必须为 0')]) {
    const plan=parseScenarioPlan([...docs,{name:'其他.md',markdown:source}],[anonymous]);
    assert.equal(plan.issues[0].source,'其他.md');
    assert.deepEqual(plan.cases,[]);assert.deepEqual(plan.scenarios,[]);
  }
  const standard='GET /health\n状态码: 200';
  assert.equal(parseMarkdown(standard).cases.length,1);
  const common=readFileSync(new URL('./spec-sample.md',import.meta.url),'utf8');
  assert.deepEqual(planFor(common).scenarios,[]);
  assert.equal(parseSpecBatch(docs).specs[0].suggestions.length,4);
  assert.deepEqual(parseSpecBatch(docs).cases,[]);
});

test('只保留数学上精确的整数示例：不把小数舍入、下溢或负零转成成功码',()=>{
  const numeric=doc.replace('status | String','status | integer');
  for(const literal of ['0.9999999999999999999999','1.0000000000000001','1e-1000','-0.0','0.01']) {
    const plan=planFor(numeric.replace('"status":"1"','"status":'+literal));
    assert.deepEqual(plan.issues,[]);
    assert.deepEqual(plan.scenarios.map(s=>s.role),['anonymous'],literal);
    assert.equal(plan.scenarios[0].field.expected,401);
    assert.ok(plan.manual.some(row=>row.line===13 && row.message.includes('示例')));
  }
  for(const literal of ['1','1.0','0.01e2','10e-1','1.000e+0']) {
    const plan=planFor(numeric.replace('"status":"1"','"status":'+literal));
    assert.equal(plan.scenarios.length,6,literal);
    assert.equal(plan.scenarios[1].field.expected,1);
    assert.equal(plan.scenarios[1].origin,'example');
  }
});
