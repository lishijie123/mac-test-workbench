import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSmartPlan,isSafeSmartQuery} from './smart-plan.mjs';
import {parseScenarioPlan} from './scenario-plan.mjs';
import {parseSpecBatch} from './spec-batch.mjs';

const md=[
  '# 目录条目状态',
  '| 地址 | 测试环境：https://qa.invalid 正式环境：https://live.invalid |',
  '|---|---|',
  '| 接口地址 | /catalog/check |',
  '| 请求方式 | HTTP/GET |',
  '| 是否登录 | 是 |',
  '| 请求头部 | 参数名称 | 参数类型 | 参数说明 |',
  '| <br> | <br> | <br> |',
  '| 请求参数 | 参数名称 | 参数类型 | 参数说明 |',
  '| 入参规范 | 请参考通用说明 |',
  '| 入参示例 | url?param={} |',
  '| 响应参数 | 参数名称 | 参数类型 | 参数说明 |',
  '| status | String | 状态码401 = 未登录 |',
  '| data | object | 条目 |',
  '| --visibility | Integer | 可见状态：0=隐藏，1=展示； |',
  '| --starred | int | 是否在收藏列表0 = 否 1=是 |',
  '| --other | string | 未定位字段 |',
  '| 响应示例 | {"status":"1","data":{"visibility":1,"starred":0,"note":"other-sample"}} |'
].join('\n');
const docs=markdown=>[{name:'目录.md',markdown}];
const parse=(markdown=md)=>parseSmartPlan(docs(markdown));
const replaceQuery=value=>md.replace('param={}',value);
function blocked(markdown){
  const p=parse(markdown);
  assert.equal(p.smart.ready,false);
  assert.equal(p.smart.canEditQuery,false);
  assert.deepEqual(p.smart.query,[]);assert.ok(p.smart.reason);
  assert.deepEqual(p.cases,[]);
  return p;
}

test('零配置匿名首测：来源行、原始空对象、明确业务码与待确认示例分开，不选环境或推断 HTTP',()=>{
  const result=parse('\uFEFF'+md.replaceAll('\n','\r\n'));
  const {smart}=result;
  assert.deepEqual(result.issues,[]);assert.deepEqual(result.cases,[]);
  assert.equal(result.scenarios.length,6);assert.equal(result.manual.length,1);
  assert.equal(smart.specId,'spec-1');assert.equal(smart.source,'目录.md');assert.equal(smart.sourceIndex,0);
  assert.equal(smart.ready,true);assert.equal(smart.queryLine,11);assert.equal(smart.line,13);
  assert.deepEqual(smart.query,[{name:'param',value:'{}'}]);
  assert.equal(encodeURIComponent(smart.query[0].value),'%7B%7D');
  assert.deepEqual(smart.field,{path:'status',type:'string',expected:'401'});
  assert.equal(smart.method,'GET');assert.equal(smart.path,'/catalog/check');
  assert.equal(smart.status,null);assert.equal(smart.statusLine,null);
  assert.equal(result.scenarios.find(s=>s.id===smart.anonymousId).role,'anonymous');
  assert.equal(result.scenarios.find(s=>s.id===smart.loginId).origin,'example');
  assert.match(smart.notes[0],/公共参数/);
  assert.doesNotMatch(JSON.stringify(result),/qa\.invalid|live\.invalid|other-sample|通用说明/);
  assert.equal(parseScenarioPlan(docs(md)).smart,undefined);
  assert.equal(parseSpecBatch(docs(md)).smart,undefined);
});

test('只有明确未登录场景的单一 HTTP 声明可用；别把请求方式、HTTP 网址或业务码当状态预期',()=>{
  for (const [field,text,status] of [['使用备注','未登录时 HTTP 状态码：401',401],['接口说明','未登录 HTTP 200',200]]) {
    const {smart}=parse(md+'\n| '+field+' | '+text+' |');
    assert.equal(smart.ready,true);assert.equal(smart.status,status);assert.equal(smart.statusLine,19);
  }
  for (const note of ['HTTP 401','登录成功 HTTP 200','未登录 HTTP 500','未登录 HTTP 401 或 403',
    '未登录 HTTP 401 |\n| 接口说明 | 未登录 HTTP 200']) {
    assert.equal(blocked(md+'\n| 使用备注 | '+note+' |').smart.status,null);
  }
  assert.equal(parse(md.replace('通用说明','[文档](https://help.invalid/a)')).smart.status,null);
});

test('普通键未给值或示例不可沿用：不回显或发出，只提供手填入口，手填原值也必须安全',()=>{
  for(const value of ['', 'placeholder', 'raw-secret', '%7B%7D','{{arg}}','18446744073709551615',
    '{"ok":true}', '{"n":0.999999999999999999}', '{"n":1e-1000}', '{"x":1,"x":2}', '{"inner":{"token":"hidden"}}']) {
    const p=parse(replaceQuery('param='+value));
    assert.equal(p.smart.ready,false,value);assert.equal(p.smart.canEditQuery,true,value);
    assert.deepEqual(p.smart.queryKeys,['param']);assert.deepEqual(p.smart.query,[]);
    assert.ok(p.smart.reason);assert.doesNotMatch(JSON.stringify(p),/raw-secret|hidden|184467440737095/);
  }
  for(const value of ['{}','garden-2','查询甲','24','demo']) assert.equal(isSafeSmartQuery('param',value),true,value);
  for(const value of ['',' {}','a&b','http://other.invalid','%7B%7D','{"a":1}',[],'abc1234567','1e-1000','__proto__',
    'bearer','token-x','drop','delete','abc\n']) assert.equal(isSafeSmartQuery('param',value),false,String(value));
  assert.equal(isSafeSmartQuery('api_key','{}'),false);
  for (const pair of ['item=demo','region=local','query={}']) assert.equal(parse(replaceQuery(pair)).smart.ready,true);
});

test('敏感或多组参数、签名要求、动作路径、多接口、无匿名契约绝不自动请求',()=>{
  for (const query of ['token=demo','api_key={}','account=demo','session={} ',
    'param={}&item=demo','param={}&param={}']) blocked(replaceQuery(query));
  for(const path of ['/catalog/deleteItem','/logout','/user/reset','/order/pay','/api/purge','/execute','/q/%64elete',
    '/catalog/123456789','https://example.invalid','//other.invalid']) blocked(md.replace('/catalog/check',path));
  for(const note of ['签名请参考说明','公共参数 sign 与 nonce','需传额外参数','另需请求头'])
    blocked(md.replace('请参考通用说明',note));
  blocked(md.replace('HTTP/GET','HTTP/POST'));
  blocked(md.replace('"visibility":1','"visibility":9007199254740993'));
  blocked(md.replace('"status":"1"','"status":"0","status":"1"'));
  blocked(md+'\n'+md);
  const multi=parseSmartPlan([...docs(md),{name:'另一份.md',markdown:md}]);
  assert.equal(multi.smart.ready,false);assert.equal(multi.scenarios.length,12);
  assert.deepEqual(multi.scenarios[2].requiredTags,['spec-1:data.visibility=0']);
  assert.deepEqual(multi.scenarios[8].requiredTags,['spec-2:data.visibility=0']);
  const partial=parse(md.replace('401 = 未登录','401=未登录，403=无权限'));
  assert.equal(partial.smart.ready,true);assert.equal(partial.smart.loginId,null);
  assert.equal(partial.scenarios.length,1);
});

test('没有业务预期只允许观察；需要登录时必须由上层验证身份，不能无凭据降级发送',()=>{
  const unknown=md.replace('状态码401 = 未登录','状态码');
  for (const requiresLogin of [false,true]) {
    const plan=parse(requiresLogin?unknown:unknown.replace('是否登录 | 是','是否登录 | 否'));
    const {smart}=plan;
    assert.equal(smart.mode,'observe');assert.equal(smart.ready,true);
    assert.equal(smart.requiresLogin,requiresLogin);
    assert.equal(smart.status,null);assert.equal(smart.field,null);
    assert.equal(smart.anonymousId,null);assert.equal(smart.loginId,null);
    assert.equal(smart.line,4);assert.equal(smart.queryLine,11);
    assert.deepEqual(plan.cases,[]);
  }
  const missing=parse(unknown.replace('param={}','param=')).smart;
  assert.equal(missing.mode,'observe');assert.equal(missing.requiresLogin,true);
  assert.equal(missing.ready,false);assert.equal(missing.canEditQuery,true);
  assert.equal(parse().smart.mode,'check');assert.equal(parse().smart.requiresLogin,false);
  assert.match(blocked('# 订单流程\n1. 查看目录').smart.reason,/操作步骤/);
  blocked(md.replace('是否登录 | 是','是否登录 | 未知'));
});

test('其他示例、额外参数、明确的写操作说明和驼峰动作一律不走快捷首测',()=>{
  for (const text of ['入参示例：param=demo','q=second','url?param=demo','执行后删除账号','查询后自动发送消息']) {
    for (const changed of [md+'\n| 使用备注 | '+text+' |',md+'\n| 接口说明 | '+text+' |',
      md.replace('请参考通用说明',text)]) {
      assert.equal(blocked(changed).smart.mode,'unavailable');
    }
  }
  for (const path of ['/catalog/itemAdd','/catalog/statusSet','/catalog/itemSave','/catalog/createAccount'])
    blocked(md.replace('/catalog/check',path));
  for(const title of ['查看目录','查询用户：正常流程','订单状态校验','获取地址信息']) {
    assert.equal(parse(md.replace('目录条目状态',title)).smart.ready,true);
  }
});
