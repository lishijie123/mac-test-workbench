// 智能首测：预览不发包，每次发送都重读原文并独立核对目标、身份、参数和授权。
// 与高级测试分离，不猜测 HTTP 预期、不把观察结果写回规则或状态覆盖。
import { createHmac } from 'node:crypto';
import { parseSmartPlan, isSafeSmartQuery } from './smart-plan.mjs';
import { prepareObservation } from './runner.mjs';
import { requireInput as check, InputError } from './project-config.mjs';

export function previewSmart(data, secret) {
  check(Object.keys(data).every(k=>k==='documents'),'预览只接收原始文档。');
  const plan=parseSmartPlan(data.documents);
  if (!plan.issues.length) {
    plan.planId=createHmac('sha256',secret).update('smart:').update(JSON.stringify(data.documents)).digest('hex');
  }
  return plan;
}

export function prepareSmart(data,secret,project) {
  const login=data.mode==='login';
  const allowed=['documents','planId','id','baseUrl','projectId','mode','authorized','confirmedOrigin',
    'confirmExample','query','confirmQuery','timeoutMs'];
  if (login) allowed.push('credential','auth','header');
  check((login || data.mode==='anonymous') && Object.keys(data).every(k=>allowed.includes(k)),
    '仅可提交本次确认的只读检查，匿名请求不可附带登录信息。');
  check(data.authorized===true && data.confirmedOrigin===data.baseUrl && typeof data.confirmExample==='boolean',
    '请核对当前地址并明确确认本次请求。');
  const plan=previewSmart({documents:data.documents},secret);
  const {smart,scenarios}=plan;
  const onlyObserve=smart.mode==='observe';
  check(!plan.issues.length && plan.planId===data.planId && smart.method==='GET' &&
    (onlyObserve || smart.mode==='check'),'当前文档、会话或候选项不一致，请重新预览。');
  let scene;
  if (onlyObserve) {
    const spec=plan.specs.find(s=>s.id===smart.specId);
    check(spec && spec.id===data.id && spec.login===login && smart.requiresLogin===login &&
      spec.method==='GET' && spec.path===smart.path && !data.confirmExample,
      '仅限按文档要求的身份观察响应，不能补造预期。');
    scene={...spec,specId:spec.id,field:null};
  } else {
    scene=scenarios.find(s=>s.id===data.id);
    check(scene && smart.anonymousId && data.id===(login ? smart.loginId : smart.anonymousId) &&
      scene.specId===smart.specId && scene.path===smart.path && scene.method==='GET' &&
      scene.role===(login?'success':'anonymous') && scene.login===login &&
      (login || (scene.origin==='explicit' && data.confirmExample)),
      '文档没有可安全执行的对应检查点，请核对本次确认。');
  }

  const edit=Object.hasOwn(data,'query');
  check(edit ? smart.canEditQuery && data.confirmQuery===true :
    smart.ready && !Object.hasOwn(data,'confirmQuery'),'请先明确确认本次使用的参数。');
  const query=edit ? data.query : smart.query.map(q=>q.value);
  check(Array.isArray(query) && query.length===1 && scene.query.length===1 &&
    smart.queryKeys[0]===scene.query[0] && isSafeSmartQuery(scene.query[0],query[0]),
    '只能发送文档列明的单个普通测试参数。');
  const path=scene.path+'?'+scene.query[0]+'={{smartQuery}}';
  const variables={smartQuery:query[0]}, headers=Object.create(null);
  if (login) {
    check(project && project.baseUrl===data.baseUrl && project.id===data.projectId &&
      project.auth===data.auth && project.header===data.header &&
      (project.auth==='bearer' || project.auth==='header'),'请先选择明确登记登录方式的同一测试项目。');
    check(typeof data.credential==='string' && /^[\x20-\x7e]{1,8192}$/.test(data.credential) &&
      data.credential===data.credential.trim(),'请提供此项目的有效短期测试凭据。');
    variables.smartCredential=data.credential;
    if (project.auth==='header') headers[project.header]='{{smartCredential}}';
    else headers.Authorization='Bearer {{smartCredential}}';
  }
  const knownCodes=scenarios.filter(s=>s.specId===scene.specId && s.field.path===scene.field?.path)
    .map(s=>s.field.expected);
  let observe;
  try {
    observe=prepareObservation({baseUrl:data.baseUrl,path,headers,variables,field:scene.field?.path,knownCodes});
  } catch { throw new InputError('请求参数或登录头不适用，未发送。'); }

  // 匿名的 HTTP 声明不能挪作登录成功的条件。登录示例未经确认时只观察。
  const expectedHttp=login || onlyObserve?null:smart.status;
  const expected=data.confirmExample?scene.field.expected:null;
  return async (timeoutMs,signal)=>{
    const start=performance.now();
    const {httpStatus:actualHttp=null,actual=null,actualType=null,reason:problem}=await observe(timeoutMs,signal);
    const httpVerdict=actualHttp===null?'unavailable':expectedHttp===null?'observed':
      expectedHttp===actualHttp?'matched':'mismatch';
    const eligible=actualHttp>=200 && actualHttp<300 || (!login && [401,403].includes(actualHttp));
    let businessVerdict='unverified', reason;
    if (!eligible || problem) {
      reason=problem || '实际 HTTP 状态不适合核对本次业务条件。';
    } else if (expected===null) {
      reason=onlyObserve?'文档没有明确的业务预期，仅记录实际响应。':'仅观察当前身份的响应，未将示例作为业务预期。';
    } else {
      businessVerdict=Object.is(expected,actual)?'matched':'mismatch';
      reason=businessVerdict==='matched'?'业务码与确认值及类型一致。':'业务码缺失、类型错误或与确认值不符。';
    }
    return {id:scene.id,specId:scene.specId,sourceIndex:scene.sourceIndex,sourceLine:scene.line,
      mode:data.mode,actualHttp,expectedHttp,httpVerdict,businessVerdict,expected,actual,actualType,reason,
      durationMs:Math.round(performance.now()-start),documented:scenarios.length,requests:1,
      untestedIds:scenarios.filter(s=>s!==scene || businessVerdict==='unverified').map(s=>s.id)};
  };
}
