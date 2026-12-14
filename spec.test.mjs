import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {parseMarkdown} from './parser.mjs';
import {startWorkbench} from './workbench.mjs';
const sample=readFileSync(new URL('spec-sample.md',import.meta.url),'utf8');
const doc=sample.split('\n').slice(0,11).join('\n').replace('是否登录 | 否','是否登录 | 是').replace('region=local','region=sample-private-value')+'\n'+[
  '| label | string | 标签 |',
  '| stock | object | 库存 |',
  '| \\--count | int | 件数 |',
  '| \\--price | number | 价格 |',
  '| \\--tag | string | 标签 |',
  '| \\--archived | boolean | 库存状态 |',
  '| \\--items | array | 明细 |',
  '| \\--old | integer | 上期 |',
  '| \\--zone | string | 区域 |',
  '| 响应示例 | `{"label":"A",``"stock":{"count":0,"price":2,"tag":"a","archived":false,"items":[],"old":2`\u00a0`}}` |',
  '| 使用备注 | <br> |',
].join('\n');
const options = {status:200,auth:'bearer',checks:[
  {line:12,path:'label',kind:'type'},
  {line:14,path:'stock.count',kind:'equals',value:'2'}
]};

test('单接口规格只生成待补充草稿；示例不代替断言、环境或查询值',()=>{
  const p=parseMarkdown(doc);
  assert.equal(p.cases.length,0);assert.equal(p.format,'spec');
  assert.match(p.issues[0].message,/待补充/);
  assert.deepEqual(p.spec.query,['region']);assert.equal(p.spec.method,'GET');assert.equal(p.spec.login,true);
  assert.equal(p.spec.fields.length,9);assert.equal(p.spec.fields.filter(f=>f.path).length,8);
  assert.equal(p.spec.fields[2].path,'stock.count');assert.equal(p.spec.fields.at(-1).path,'');
  assert.doesNotMatch(JSON.stringify(p),/test\.invalid|prod\.invalid|sample-private-value/);
  const ready=parseMarkdown(doc,options);
  assert.deepEqual(ready.issues,[]);assert.equal(ready.cases.length,1);
  assert.equal(ready.cases[0].path,'/health?region={{specQuery0}}');
  assert.equal(ready.cases[0].headers.Authorization,'Bearer {{specCredential}}');
  assert.equal(ready.cases[0].expect.rules[1].value,2);
});

test('规格不可漏掉额外条件、重复行、危险路径、未支持的请求及不明确的预期',()=>{
  for(const bad of [
    doc.replace('标签','成功条件：size > 0'),doc.replace('标签','字段应大于零'),doc.replace('标签','标记必须为 0'),doc.replace('标签','业务只能等于 1'),
    doc.replace('标签','说明 | 0 | 必填 | v1 | 多余 | 附加'),doc+'\n| 预期 | 数量为 1 |',
    doc+'\nJSON 断言：{"ok":true}',doc.replace('HTTP/GET','HTTP/POST'),
    doc.replace('/health','/../bad'),doc.replace('/health','https://other.invalid/path'),
    doc.replace('region=','region=1&region='), doc.replace('是否登录','错误登录字段'),
    doc.replace('入参示例','业务断言'),doc.replace('请求头部','未知字段'),
    doc.replace('| <br> | <br> | <br> |','| <br> | X-Extra | string |'),
    doc+'\n| 请求方式 | GET |',doc+'\n| 使用备注 | 必须返回成功 |'
  ]) {
    const p=parseMarkdown(bad,options);
    assert.equal(p.cases.length,0);assert.ok(p.issues.length);
  }
  for(const bad of [
    {status:0},{status:'200'},{auth:'auto'},{auth:'header',header:'host'},
    {checks:[]},{checks:[...options.checks,options.checks[0]]},{checks:[{line:12,path:'bad',kind:'exists'}]},
    {checks:[{line:14,path:'stock.count',kind:'equals',value:'2.1'}]},
    {checks:[{line:14,path:'stock.count',kind:'type',value:'0'}]},
    {checks:[{line:99,path:'bad',kind:'exists'}]}
  ])assert.ok(parseMarkdown(doc,{...options,...bad}).issues.length);
  assert.ok(parseMarkdown('GET /ok\n状态码：200',options).issues.length);
});

test('从工作台预览到执行：未确认或缺参数时零请求，两项字段前真后假不误报',async t=>{
  let requests=0;
  const fixture=createServer((req,res)=>{
    requests++;
    assert.equal(req.url,'/health?region=a%26b');
    if(requests===4) assert.equal(req.headers['x-test'],'synthetic-credential');
    else assert.equal(req.headers.authorization,'Bearer synthetic-credential');
    res.end(JSON.stringify({label:'B',stock:{count:1,price:1.25,tag:'q',archived:false,items:[],old:1}}));
  });
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
  const baseUrl='http://127.0.0.1:'+fixture.address().port;
  t.after(()=>fixture.close());
  const app=await startWorkbench({port:0,targets:[baseUrl]});
  t.after(()=>app.close());
  const {secret}=await (await fetch(app.apiUrl+'/api/config')).json();
  const post=(route,payload)=>fetch(app.apiUrl+'/api/'+route,{method:'POST',
    headers:{Origin:app.apiUrl,'Content-Type':'application/json','X-MD-Session':secret},body:JSON.stringify(payload)});
  const payload={markdown:doc,baseUrl,authorized:true,selection:[0],specOptions:options,
    variables:{specQuery0:'a&b',specCredential:'synthetic-credential'}};
  const raw=await (await post('parse',{markdown:doc})).json();
  assert.equal(raw.cases.length,0);assert.equal(raw.spec.fields.length,9);
  for(const bad of [{specOptions:undefined},{baseUrl:undefined},{authorized:false},{variables:{}},
    {variables:{specCredential:'example'}},{variables:{specQuery0:'a'}},{variables:{specCredential:' ',specQuery0:'a'}},
    {specOptions:{...options,auth:'header',header:'__proto__'}},
    {markdown:doc+'\n预期必须成功'}]){
    assert.equal((await post('run',{...payload,...bad})).status,400);
  }
  assert.equal(requests,0);
  const run=async opts=>{
    const response=await post('run',{...payload,specOptions:opts});
    assert.equal(response.status,200);
    const text=await response.text();
    assert.doesNotMatch(text,/synthetic-credential|a%26b|sample-private-value/);
    return JSON.parse(text.split('\n')[0]).data;
  };
  const failed=await run(options);
  assert.equal(failed.status,'failed');
  assert.deepEqual(failed.checks.map(c=>c.passed),[true,true,false]);
  assert.deepEqual(failed.fieldSummary,{documented:9,selected:2,executed:2,equality:1});
  assert.match(failed.evidenceSvg,/文档字段 9 项 · 已选 2 项（存在或类型 1，值匹配 1） · 已执行 2 项/);
  assert.doesNotMatch(failed.evidenceSvg,/stock|label|credential/);
  const all={...options,checks:raw.spec.fields.map(f=>({line:f.line,path:f.path||'stock.zone',kind:f.path?'type':'exists'}))};
  const absent=await run(all);
  assert.deepEqual(absent.checks.slice(1).map(c=>c.passed),[true,true,true,true,true,true,true,true,false]);
  assert.equal(absent.checks.at(-1).actual,'缺失');
  const passed=await run({...all,checks:all.checks.slice(0,-1)});
  assert.equal(passed.status,'passed');assert.equal(passed.fieldSummary.executed,8);assert.equal(requests,3);
  assert.match(passed.evidenceSvg,/未验证业务值/);
  const custom=await run({...options,auth:'header',header:'X-Test',checks:[options.checks[0]]});
  assert.equal(custom.status,'passed');assert.equal(requests,4);
});

test('规格表拒绝异常示例与超界数值预期，保留字符串 ID；登录头不得为原型保留名', () => {
  for(const header of ['__proto__','__PROTO__','Constructor','prototype','Host']) {
    const plan=parseMarkdown(doc,{...options,auth:'header',header});
    assert.equal(plan.cases.length,0);
    assert.ok(plan.issues.length);
  }
  for(const [line,path] of [[14,'stock.count'],[15,'stock.price']]) {
    const plan=parseMarkdown(doc,{...options,checks:[{line,path,kind:'equals',value:'9007199254740993'}]});
    assert.equal(plan.cases.length,0);
    assert.equal(plan.issues[0].line,line);
    assert.match(plan.issues[0].message,/长 ID/);
  }
  for(const bad of ['"count":9007199254740993','"count":1,"count":2']) {
    const plan=parseMarkdown(doc.replace('"count":0',bad),options);
    assert.equal(plan.cases.length,0);
    assert.match(plan.issues[0].message,/长 ID|重复字段/);
  }
  const valid=parseMarkdown(doc,{...options,auth:'header',header:'X-Test',
    checks:[{line:12,path:'label',kind:'equals',value:'9007199254740993'}]});
  assert.deepEqual(valid.issues,[]);
  assert.equal(valid.cases[0].expect.rules[0].value,'9007199254740993');
  assert.deepEqual(Object.keys(valid.cases[0].headers),['X-Test']);
  assert.equal(valid.cases[0].headers['X-Test'],'{{specCredential}}');
});
