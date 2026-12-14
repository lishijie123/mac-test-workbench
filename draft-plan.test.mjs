import test from 'node:test';
import assert from 'node:assert/strict';
import {parseDraftPlan,isDraftOnly} from './draft-plan.mjs';

const A=String.raw`| **地址** | 测试环境：<https://lab.invalid/catalog/bookmark>　正式环境：<https://live.invalid/catalog/bookmark> |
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

const B=String.raw`| **地址** | 测试环境：<https://lab.invalid/catalog/list>　正式环境：<https://live.invalid/catalog/list> |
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

const C=String.raw`| **地址** | <https://lab.invalid/entry/read>[<br>](https://help.invalid/guide) |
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

const D=String.raw`| **地址** | https://lab.invalid/entry/parts |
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

const E=String.raw`| **地址** | https://lab.invalid/collection/next |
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

const docs=(...rows)=>rows.map(markdown=>({name:'sensitive-filename.md',markdown}));
function parse(...rows) {
  const p=parseDraftPlan(docs(...rows));
  assert.equal(p.displayOnly,true);assert.equal(p.executable,false);
  assert.deepEqual(p.cases,[]);assert.equal(p.planId,undefined);
  assert.deepEqual(p.issues,[]);
  assert.doesNotMatch(JSON.stringify(p),/\.invalid|placeholder-only|sample-only|opaque-value|sample-contact|sensitive-filename|test_session|https?:|hidden-private/i);
  return p.drafts;
}

test('五种纵向表全部只读，保留来源而非文件名和业务示例，不产生运行签名',()=>{
  const files=[A,B,C,D,E];
  const drafts=parse(...files);
  assert.equal(drafts.length,5);
  for (const [i,d] of drafts.entries()) {
    assert.equal(d.sourceIndex,i);assert.equal(d.line,1);assert.equal(d.executable,false);
    assert.equal(isDraftOnly(docs(files[i])),true);
    assert.ok(d.candidates.length && d.candidates.every(c=>c.line>0 && c.reason));
  }
  const [a,b,c,d,e]=drafts;
  assert.equal(a.method,'POST');assert.equal(a.path,'/catalog/bookmark');assert.equal(a.login,true);
  assert.deepEqual(a.inputs.map(f=>f.name),['entryKey']);assert.equal(a.inputs[0].required,null);
  assert.equal(a.fields.length,2);assert.ok(a.candidates.some(x=>x.kind==='auth'));
  assert.equal(a.body.length+a.query.length,0);assert.ok(a.riskCodes.includes('common'));
  assert.equal(b.headers.length,1);assert.equal(b.inputs[0].required,true);
  assert.deepEqual(b.headers[0].rules,[{kind:'fixed',value:2,line:6}]);
  assert.equal(b.fields[2].path,'record.refId');assert.equal(b.fields[2].exampleLine,15);
  assert.ok(!parse(C.replace('opaque-value','qa-cipher-84'))[0].riskCodes.includes('encrypted'));
  assert.equal(c.path,'/entry/read');assert.equal(c.fields.length,2);assert.ok(c.riskCodes.includes('cookie'));
  assert.equal(c.fields[0].path,null);assert.equal(c.inputs.length,0);
  assert.equal(d.fields.length,4);assert.equal(d.fields[2].path,'info.source');assert.equal(d.fields[3].type,null);
  assert.ok(d.riskCodes.includes('ambiguous'));assert.ok(!d.fields.some(f=>f.example));
  assert.deepEqual(e.inputs.map(f=>f.defaultCandidate),[1,10,null]);assert.equal(e.inputs[0].required,false);
  assert.ok(e.fields.slice(1).every(f=>f.path===null));assert.ok(e.riskCodes.includes('dependency'));
  assert.equal(e.candidates.filter(c=>c.kind==='state' && c.origin==='manual').length,4);
});

test('普通格式不降级；纵向规格中的认证、签名、密文、写操作和跨次依赖不能转入旧执行',()=>{
  const ordinary='| 地址 | 本机测试 |\n| 请求方式 | HTTP/GET |\n| 响应参数 | 参数名称 | 参数类型 |';
  assert.equal(isDraftOnly(docs(ordinary)),false);
  assert.equal(isDraftOnly(docs('## POST /demo\n状态码: 200')),false);
  for (const text of ['signData','signParam','s**ig**natureKey','signed','ｓｉｇｎ','需验签','加 密','须依赖前次响应','Cookie','加密项','删除账号','首次响应给出时间，后续请求带上'])
    assert.equal(isDraftOnly(docs(ordinary+'\n| 接口说明 | '+text+' |')),true,text);
  assert.equal(parse(B.replace('请求头部','头部参数').replaceAll('<br>','\u00a0'))[0].headers.length,1);
});

test('拒绝无效列布局、元信息跨段与凭据形态标识符',()=>{
  const bad=A.replace('参数名称 | 参数类型 | 参数说明','参数示例 | 参数类型 | 参数名称')
    .replace('entryKey | <br> | <br>','TEMP_TOKEN_1742 | String | X-Token');
  assert.deepEqual(parse(bad)[0].inputs,[]);
  for (const key of ['ghp_hidden-private','sk_hidden-private','12345678901','hidden-private@demo.invalid',
    'z'.repeat(50),'abc12345678','<br> | hidden-private','__proto__','constructor']) {
    assert.deepEqual(parse(A.replace('entryKey',key))[0].inputs,[]);
  }
  for (const meta of ['后端联系人','联系人','对接人','示例','备注'])
    assert.deepEqual(parse(A.replace('| <br> | entryKey','| **'+meta+'** | |\n| <br> | hidden-private'))[0].inputs,[]);
});

test('多值、否定、条件与疑问均不提升为明示规则',()=>{
  for (const t of ['不固定为2','非固定值2','未固定为2','不能固定为2','固定为2；否则固定为3','固定为2？','固定为2或3'])
    assert.deepEqual(parse(B.replace('固定为2',t))[0].headers[0].rules,[],t);
  for (const t of ['必填项待确认','必填？','如果启用则必填','待定','可能必填'])
    assert.equal(parse(B.replace('必填',t))[0].inputs[0].required,null,t);
});

test('只保留确定的路径、结构及行号；冲突地址和不安全的响应示例只提示核对',()=>{
  for (const path of ['/other','/a?token=hidden-private','/sk_hidden-private','/12345678901234','/token/hidden-private','/%2e%2e/a'])
    assert.equal(parse(A.replace('live.invalid/catalog/bookmark','live.invalid'+path))[0].path,null);
  for (const raw of ['{"k":1,"k":2}','{"x":9007199254740993}','{"record":123}']) {
    const [b]=parse(B.replace(/\{"resultCode".*\}/,raw));
    assert.ok(b.riskCodes.includes('ambiguous'));
    assert.ok(b.fields.every(f=>!f.rules.length));
  }
  const [repeated]=parse(B.replace('| **响应示例**','| <br> | record | Object | 补充 |\n| <br> | ..........other | Integer | 编号 |\n| **响应示例**'));
  assert.ok(repeated.fields.slice(1).every(f=>f.path===null && !f.example));
  const [a,b]=parse('# 示例\n'+A+'\n'+B);
  assert.equal(a.line,2);assert.equal(b.line,15);
  assert.equal(parse(A.replace('请求参数','查询参数'))[0].query.length,1);
  assert.equal(parse(A.replace('请求参数','请求体'))[0].body.length,1);
});

test('文档、字段、总字节限制；非接口文档无草稿',()=>{
  for (const input of [[],docs('功能要求'),docs(A.repeat(1000)),docs(...Array(51).fill(A)),[{name:'a',markdown:A,extra:true}]]) {
    const result=parseDraftPlan(input);
    assert.ok(result.issues.length);assert.deepEqual(result.cases,[]);
  }
});
