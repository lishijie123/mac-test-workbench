// 会话内的状态测试。浏览器只选择检查点和独立前置条件，不接收请求模板或自定义预期。
import { createHmac } from 'node:crypto';
import { previewSmart } from './smart-server.mjs';
import { isSafeSmartQuery } from './smart-plan.mjs';
import { parseScenarioPlan } from './scenario-plan.mjs';
import { preflightSpecBatch, runCases } from './runner.mjs';
import { InputError, requireInput as check } from './project-config.mjs';

const only=(x,keys)=>!!x && typeof x==='object' && !Array.isArray(x) && Object.keys(x).every(k=>keys.includes(k));
const validId=id=>typeof id==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
const digest=(documents,key)=>createHmac('sha256',key).update(JSON.stringify(documents)).digest('hex');
const same=(a,b)=>Object.is(a,b);

export function previewScenarios(data,key) {
  check(only(data,['documents']),'状态预览只接收原始文档。');
  const plan=parseScenarioPlan(data.documents);
  if (!plan.issues.length) plan.planId=digest(data.documents,key);
  return plan;
}

function identitiesOf(rows,plan) {
  check(Array.isArray(rows) && rows.length>0 && rows.length<=50,'请明确选择测试身份或匿名访问。');
  const byId=new Map(), aliases=new Set(), credentials=new Set();
  const knownTags=new Set(plan.scenarios.flatMap(s=>s.requiredTags));
  for (const identity of rows) {
    check(only(identity,['id','alias','anonymous','tags','credential']) && validId(identity.id) &&
      !byId.has(identity.id) && typeof identity.anonymous==='boolean' &&
      identity.anonymous===(identity.id==='anonymous'),'身份标识无效或重复。');
    const {alias,tags,credential}=identity;
    check(typeof alias==='string' && !!alias.trim() && alias===alias.trim() && alias.length<=40 &&
      !/[\x00-\x1f\x7f]/.test(alias) && !aliases.has(alias),'请使用不重复的简短测试别名。');
    check(Array.isArray(tags) && tags.length<=knownTags.size && tags.every(tag=>knownTags.has(tag)) &&
      new Set(tags.map(tag=>tag.split('=')[0])).size===tags.length,'身份前置状态不在文档中、重复或互相矛盾。');
    if (identity.anonymous) {
      check(!tags.length && !Object.hasOwn(identity,'credential'),'匿名访问不可携带凭据或已登录标签。');
    } else {
      check(typeof credential==='string' && /^[\x20-\x7e]{1,8192}$/.test(credential) &&
        credential===credential.trim() && !credentials.has(credential),
        '登录身份需要互不重复的短期凭据，使用单行可打印 ASCII，首尾无空格。');
      credentials.add(credential);
    }
    byId.set(identity.id,identity);
    aliases.add(alias);
  }
  return byId;
}

function selectRows(data,plan,project,businessOnly=false) {
  const byId=identitiesOf(data.identities,plan);
  const used=new Set(), selected=[];
  const login=data.identities.some(i=>!i.anonymous);
  if (login) {
    check((data.auth==='bearer' && !Object.hasOwn(data,'header')) ||
      (data.auth==='header' && typeof data.header==='string'),'请确认所选身份的登录方式。');
    check(!project || (data.auth===project.auth && data.header===project.header),'身份登录方式与当前项目不一致。');
  } else check(!Object.hasOwn(data,'auth') && !Object.hasOwn(data,'header'),'仅匿名测试不得附带登录设置。');
  check(Array.isArray(data.scenarios) && data.scenarios.length>0 && data.scenarios.length<=50,'每批请选择 1–50 个检查点。');
  check(data.readyOnly===undefined || typeof data.readyOnly==='boolean','请明确确认运行范围。');
  check(data.readyOnly===true || data.scenarios.length===plan.scenarios.length,
    '存在未测检查点，请补齐或明确选择仅运行就绪项。');
  let previous=-1;
  for (const row of data.scenarios) {
    check(only(row,['id','identityId','status','confirmed','exampleConfirmed','query','prerequisiteId','prerequisiteConfirmed']) &&
      row.confirmed===true && (businessOnly ? row.status===null :
        Number.isInteger(row.status) && row.status>=100 && row.status<=599),
      '请按当前模式确认检查点与业务条件，不接受额外指令。');
    const index=plan.scenarios.findIndex(s=>s.id===row.id);
    check(index>previous,'检查点不存在、重复或顺序不正确，请重新核对。');
    previous=index;
    const scenario=plan.scenarios[index], identity=byId.get(row.identityId);
    check(identity && (scenario.authMode==='none')===identity.anonymous &&
      scenario.requiredTags.every(tag=>identity.tags.includes(tag)),'身份不符合所选检查点的独立前置状态。');
    if (!businessOnly) check((row.status>=200 && row.status<300) || (identity.anonymous && [401,403].includes(row.status)),
      '登录身份仅允许预期 2xx，匿名可明确选择 2xx、401 或 403。业务值不是 HTTP 状态。');
    let guard;
    if (scenario.role==='enum') {
      const guards=plan.scenarios.filter(p=>p.specId===scenario.specId && p.role==='success');
      guard=guards[0];
      check(guards.length===1 && guard.id===row.prerequisiteId && row.prerequisiteConfirmed===true,
        '每个登录状态都须确认同一接口唯一的成功业务码，不能只排除未登录。');
    } else check(['success','anonymous'].includes(scenario.role) &&
      !Object.hasOwn(row,'prerequisiteId') && !Object.hasOwn(row,'prerequisiteConfirmed'),'登录前置来源无效。');
    check(scenario.origin==='example' ? row.exampleConfirmed===true : !Object.hasOwn(row,'exampleConfirmed'),
      '示例并非业务规则，必须单独确认示例值。');
    check(Array.isArray(row.query) && row.query.length===scenario.queryKeys.length &&
      row.query.every(v=>typeof v==='string' && v.trim() && v.length<=8192),'请按文档补齐每个检查点的查询参数。');
    if (identity.anonymous) check(!scenario.query.some(k=>/token|cookie|authorization|credential|password|session|api[_-]?key/i.test(k)),
      '匿名访问禁止通过查询参数传递凭据。');
    const options={id:row.id,status:row.status,confirmed:true};
    if (!identity.anonymous) {
      options.identity=identity.id;
      options.auth=data.auth;
      if (data.auth==='header') options.header=data.header;
    }
    if (row.exampleConfirmed || guard?.origin==='example') options.exampleConfirmed=true;
    used.add(identity.id);
    selected.push({scenario,options,identity,row,index,guard});
  }
  check(used.size===byId.size,'请勿提交与本轮无关的身份信息。');
  return selected;
}

// 只合并同一接口、身份及全部参数一致的 GET。每个身份都独立检查业务登录状态。
function groupRequests(rows,plan) {
  const groups=new Map(), variables=Object.create(null);
  for (const entry of rows) {
    const {scenario:s,row,identity,item}=entry;
    const key=JSON.stringify([s.specId,identity.id,row.query]);
    let group=groups.get(key);
    if (!group) {
      group={item,rows:[],rules:[],specId:s.specId};
      groups.set(key,group);
      s.queryKeys.forEach((name,i)=>{variables[name]=row.query[i];});
      if (!identity.anonymous) variables[s.credentialKey]=identity.credential;
    }
    check(row.status===group.item.expect.status,'同一请求不能确认不同的 HTTP 状态。');
    check(!group.rows.some(({scenario:other})=>other.field.path===s.field.path &&
      !same(other.field.expected,s.field.expected)),'同一请求不能验证互斥的状态值。');
    group.rows.push(entry);
  }
  const cases=[];
  for (const group of groups.values()) {
    const {item,rules,rows,specId}=group;
    const local=plan.scenarios.filter(s=>s.specId===specId);
    const indexes=new Map();
    const equal=s=>{
      if (!indexes.has(s.id)) {
        const rule={kind:'equals',path:s.field.path,value:s.field.expected,line:s.line};
        indexes.set(s.id,rules.push(rule)-1);
      }
      return indexes.get(s.id);
    };
    for (const entry of rows) {
      const s=entry.scenario;
      entry.rule=equal(s);
      if (entry.guard) entry.success=equal(entry.guard);
      // 仅允许回显同一字段文档中已经列出的枚举值，绝不输出任意响应数据。
      entry.alternatives=local.filter(p=>p.field.path===s.field.path && p!==s)
        .map(p=>({index:equal(p),expected:p.field.expected}));
    }
    cases.push({...item,expect:{status:item.expect.status,rules}});
  }
  return {groups:[...groups.values()],cases,variables};
}

export function prepareScenarios(data,key,project) {
  check(only(data,['documents','planId','baseUrl','projectId','authorized','readyOnly','identities',
    'scenarios','auth','header','timeoutMs']),'状态测试不接受其他配置、预期或变量。');
  const draft=previewScenarios({documents:data.documents},key);
  check(!draft.issues.length && draft.planId===data.planId,'文档、会话或检查点有变，请重新预览并核对。');
  const rows=selectRows(data,draft,project);
  const parsed=parseScenarioPlan(data.documents,rows.map(r=>r.options));
  check(!parsed.issues.length && parsed.cases.length===rows.length,
    '已选状态检查未能从原文重新生成，请核对登录方式、HTTP 状态和前置条件。');
  rows.forEach((entry,i)=>{
    const item=entry.item=parsed.cases[i], {scenario:s,identity}=entry;
    const [rule]=item.expect.rules;
    check(item.id===s.id && item.method==='GET' && item.expect.rules.length===1 &&
      rule.kind==='equals' && rule.path===s.field.path && same(rule.value,s.field.expected) &&
      (identity.anonymous ? Object.keys(item.headers).length===0 : !!s.credentialKey),
      '原始文档与已确认的状态不一致。');
  });
  return preflight(rows,draft,data.baseUrl);
}

// 登录向导没有通用 HTTP 预期；只依据智能预览准许的单一只读接口生成请求。
// 匿名检查由 smart/run 单独核对原文可能指定的匿名 HTTP 状态。
export function prepareGuided(data,key,project) {
  check(only(data,['documents','planId','baseUrl','projectId','confirmedOrigin','authorized','readyOnly',
    'identities','scenarios','auth','header','timeoutMs','confirmQuery']) && data.authorized===true &&
    data.confirmedOrigin===data.baseUrl && project && project.id===data.projectId &&
    project.baseUrl===data.baseUrl && ['bearer','header'].includes(project.auth),
    '请确认已登记的登录项目和本次授权目标。');
  const draft=previewSmart({documents:data.documents},key);
  const {smart}=draft;
  check(!draft.issues.length && draft.planId===data.planId && smart.mode==='check' &&
    smart.loginId && smart.canEditQuery && smart.queryKeys.length===1 &&
    (!Object.hasOwn(data,'confirmQuery') || data.confirmQuery===true),
    '只允许使用同一份已预览的安全只读接口。');
  const rows=selectRows(data,draft,project,true);
  const value=rows[0].row.query[0], [queryKey]=smart.queryKeys;
  check(isSafeSmartQuery(queryKey,value) && (data.confirmQuery===true ||
    (smart.ready && value===smart.query[0]?.value)), '请核对并确认唯一的安全查询参数。');
  for (const entry of rows) {
    const {scenario:s,identity,row}=entry;
    check(s.login && !identity.anonymous && s.credentialKey && s.specId===smart.specId &&
      s.method==='GET' && s.path===smart.path && s.query.length===1 && s.query[0]===queryKey &&
      row.query.length===1 && row.query[0]===value &&
      (s.id===smart.loginId || (s.role==='enum' && entry.guard?.id===smart.loginId)),
      '仅限同一接口、同一查询及已确认登录前置的状态检查。');
    const token='{{'+s.credentialKey+'}}';
    entry.item={id:s.id,method:'GET',path:s.path+'?'+queryKey+'={{'+s.queryKeys[0]+'}}',
      headers:project.auth==='bearer'?{Authorization:'Bearer '+token}:{[project.header]:token},
      expect:{status:null}};
  }
  return preflight(rows,draft,data.baseUrl,true);
}

function preflight(rows,draft,baseUrl,businessOnly=false) {
  const batch=groupRequests(rows,draft);
  try { preflightSpecBatch(batch.cases,baseUrl,batch.variables,businessOnly); }
  catch (e) { throw new InputError(e.message); }
  const untestedIds=draft.scenarios.filter(s=>!rows.some(r=>r.scenario===s)).map(s=>s.id);
  const summary={documented:draft.scenarios.length,total:rows.length,passed:0,failed:0,error:0,blocked:0,
    untested:untestedIds.length,untestedIds,requests:batch.cases.length,manual:draft.manual.length};
  return {...batch,summary,businessOnly};
}

function outcome(entry,group,raw,requestIndex,businessOnly) {
  const s=entry.scenario;
  const result={id:s.id,scenarioId:s.id,specId:s.specId,sourceIndex:s.sourceIndex,sourceLine:s.line,
    requestIndex,method:'GET',httpStatus:raw.httpStatus,durationMs:raw.durationMs,checks:[],prerequisiteFailed:false};
  if (businessOnly) Object.assign(result,{assertionScope:'business-only',
    httpVerdict:raw.httpStatus===undefined?'unavailable':'observed'});
  const finish=(status,message)=>({...result,status,message});
  if (raw.status==='error' || raw.status==='blocked') return finish(raw.status,raw.message);
  const fields=businessOnly ? raw.checks : raw.checks.slice(1);
  if (!businessOnly) result.checks.push({...raw.checks[0],kind:'http'});
  if (!businessOnly && !raw.checks[0].passed) {
    result.prerequisiteFailed=true;
    return finish('failed','HTTP 状态不符，未计业务状态通过。');
  }
  if (fields[0]?.label==='响应 JSON 有效性' || fields.length!==group.rules.length) {
    result.checks.push({kind:'json',label:'响应 JSON 有效性',passed:false,expected:'有效',actual:'无效'});
    return finish('failed','响应 JSON 无效或有歧义，未计业务状态通过。');
  }
  if (entry.guard) {
    const valid=fields[entry.success].passed;
    result.checks.push({kind:'prerequisite',label:'登录前置',passed:valid,expected:'满足',actual:valid?'满足':'不满足'});
    if (!valid) {
      result.prerequisiteFailed=true;
      return finish('blocked','登录前置不满足，不能判定该状态。请核对业务码和身份。');
    }
  }
  const business=fields[entry.rule], expected=s.field.expected;
  const actual=business.passed ? expected : entry.alternatives.find(a=>fields[a.index].passed)?.expected;
  result.checks.push({kind:'business',label:'JSON · 第 '+s.line+' 行 · 业务状态',passed:business.passed,
    expected,actual:actual??(business.actual==='〈缺失〉'?'〈缺失〉':'〈未匹配〉')});
  return business.passed ? finish('passed',businessOnly?'该业务状态通过，HTTP 仅记录实际值。':'HTTP 与该业务状态均通过。')
    : finish('failed','第 '+s.line+' 行的业务状态与确认值不符。');
}

export async function runScenarios(batch,options,onResult) {
  let requestIndex=0;
  const {cases,variables,groups,summary,businessOnly}=batch;
  await runCases({...options,cases,variables,specBatch:true,exactStates:true,businessOnly},raw=>{
    const group=groups[requestIndex++];
    for (const entry of group.rows) {
      const result=outcome(entry,group,raw,requestIndex,businessOnly);
      summary[result.status]++;
      onResult(result,entry.index+1);
    }
  });
  return summary;
}
