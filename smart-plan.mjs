// 首测仅给出建议，不连接目标。服务端在用户确认后使用原文重新计算，不信任客户端的请求模板。
import {parseScenarioPlan} from './scenario-plan.mjs';

const ordinaryKey = name => typeof name==='string' &&
  /^(?:params?|item|region|q|query|keyword|language|lang|category|type|page|size|limit|data)$/i.test(name);
const secret = /token|cookie|auth|credential|password|passwd|secret|session|key|bearer|signature|private|密钥|令牌|密码|凭据/i;
const actions = /delete|remove|reset|update|insert|create|modify|submit|revoke|logout|signout|unlink|bind|approve|grant|cancel|recharge|refund|transfer|withdraw|purchase|checkout|send|publish|upload|register|dispatch|execute|destroy|erase|purge|assign|release|subscribe|notify|invoke|trigger|commit|redeem|charge|disable|enable|change|mutate|toggle|activate|close|install|sync/i;
const actionWord = /(?:^|[/_.-])(?:add|set|edit|write|save|put|del|pay|buy|post|patch|login|signin|run|push|clear|drop|link|join|start|stop)(?:[/_.-]|$)/i;
const writes = text => actions.test(text) || actionWord.test(text.replace(/([a-z0-9])([A-Z])/g,'$1/$2'));
const readPath = path => /^\/[a-zA-Z0-9_./-]{1,255}$/.test(path) &&
  !writes(path) && !secret.test(path) && !/\d{7,}/.test(path);
const writeIntent = text => /删除|清空|注销|解绑|重置|发放|发送|付款|扣款|充值|转账|支付|提现|下单|修改|提交|写入|新建|创建|导入|上传|撤销|启用|停用|执行操作/.test(text) &&
  (!/^(?:查询|查看|获取|读取|检查|判断|是否)/.test(text) || /(?:后|并|触发|执行|导致|同时|将|自动)/.test(text));
const extraExample = /(?:入参|请求|查询参数)(?:示例|样例)|(?:^|[^\w-])[a-z_][\w.-]*\s*[=＝]/i;

// 手填也只支持单一、简短的普通查询值；空对象是原文字符串，不解析为对象、不提前编码。
export function isSafeSmartQuery(name, value) {
  if (!ordinaryKey(name) || typeof value!=='string') return false;
  if (value==='{}') return true;
  return !/^(?:[-_]+|\d+e[-+]?\d+|__proto__|prototype|constructor)$/i.test(value) &&
    /^[a-zA-Z0-9_\-\u4e00-\u9fff]{1,16}$/.test(value) &&
    !secret.test(value) && !writes(value) && !writeIntent(value) && !/\d{7,}|^(?:null|undefined|none|unknown|n\/a|todo|xxx+|待填|必填|示例)$/i.test(value);
}
const automatic = (name,value) => isSafeSmartQuery(name,value) &&
  (value==='{}' || /^(?:demo|test|sample|local|sandbox)$/i.test(value));

export function parseSmartPlan(documents) {
  const metadata=new Map();
  const plan=parseScenarioPlan(documents,undefined,(id,data)=>metadata.set(id,data));
  const smart={
    mode:'unavailable', requiresLogin:false, ready:false, reason:'', specId:null, anonymousId:null, loginId:null,
    source:'', sourceIndex:0, line:null, queryLine:null, status:null, statusLine:null,
    path:'', method:'GET', name:'未登录检查', field:null, query:[], queryKeys:[], canEditQuery:false, notes:[]
  };
  const result={...plan,format:'smart-plan',smart};
  const stop = message => { smart.reason=message; return result; };
  if (plan.issues.length) return stop(plan.issues.some(i=>i.message.includes('未识别到独立')) ?
    '没有找到可用的接口规格表。请提供 GET 请求与入参示例，操作步骤不能直接作为请求。' :
    '文档有未能确认的内容，请先核对提示行。');
  if (documents.length!==1 || plan.specs.length!==1)
    return stop('快速首测一次只处理一个接口。多接口请使用批量测试。');
  const [spec]=plan.specs;
  Object.assign(smart,{specId:spec.id,source:spec.source,sourceIndex:spec.sourceIndex,path:spec.path});
  const {queryExample:input,prose}=metadata.get(spec.id);
  if (!input || spec.query.length!==1)
    return stop('未能确定唯一的查询参数，请在高级模式中核对。');
  smart.queryLine=input.line;
  const [key]=spec.query;
  if (!ordinaryKey(key)) return stop('参数可能含身份信息或用途不明确，不能自动使用。');
  if (spec.method!=='GET' || !readPath(spec.path) || writeIntent(spec.name) ||
      prose.some(row=>writeIntent(row.value) || /\b(?:delete|post|put|patch|update|reset|remove)\b/i.test(row.value)))
    return stop('无法确认这是安全的只读查询，请在高级模式核对接口用途。');
  const anonymous=plan.scenarios.filter(s=>s.specId===spec.id && s.role==='anonymous' &&
    s.origin==='explicit' && s.authMode==='none' && !s.login);
  if (anonymous.length>1) return stop('未登录业务码不唯一，请核对文档。');
  if ([spec.name,...spec.fields.map(f=>f.description),...prose.map(r=>r.value)].some(text=>extraExample.test(text)))
    return stop('文档中有其他参数示例或赋值，请人工核对后再测试。');

  let status=null, statusLine=null, common=false;
  for (const {key:row,value,line} of prose) {
    if (/签名|凭证|额外参数|附加参数|公共请求头|必传|必填|需要?传|另需|需带|携带|鉴权|授权头|登录头|header|\b(?:sign|nonce|timestamp|appid)\b|[?&]\w+=/i.test(value) || secret.test(value))
      return stop('文档另有参数或认证要求，请先核对公共参数和请求头。');
    if ((row==='入参规范' && value && !/^(?:无|<br\s*\/?>|-+)$/i.test(value)) ||
        /公共|通用规范|共用规范/.test(value)) common=true;
    if (!/HTTP(?!S?:\/\/)/i.test(value)) continue;
    const match=value.match(/^未登[录陆](?:时)?\s*HTTP\s*(?:状态码)?\s*[:：]?\s*(2\d\d|401|403)[。；;]?$/i);
    if (!match || status!==null || !anonymous.length || !['接口说明','使用备注'].includes(row))
      return stop('无法确定未登录时的 HTTP 状态要求，请在高级模式核对。');
    status=Number(match[1]);statusLine=line;
  }

  if (common) smart.notes.push('仅使用所示示例，不自动补充公共参数。若接口提示缺少参数，请补充配置。');
  const [check]=anonymous;
  const success=plan.scenarios.filter(s=>s.specId===spec.id && s.role==='success' && s.authMode==='identity');
  Object.assign(smart,{
    mode:check?'check':'observe', requiresLogin:!check && spec.login,
    status, statusLine, anonymousId:check?.id??null, loginId:check && success.length===1 ? success[0].id : null,
    line:check?.line??spec.line, field:check?.field??null, queryKeys:[key], canEditQuery:true,
    name:check?'未登录时返回业务码 '+String(check.field.expected):'只观察一次返回，不判通过'
  });
  // 上游已校验 url?键=值 的完整结构。原样保留值，不做 URL 解码或 JSON 改写。
  const value=input.value.slice(input.value.indexOf('=')+1);
  if (!automatic(key,value)) return stop('请填一个可公开的测试查询值。文档中的值为空或不适合直接使用。');
  smart.query=[{name:key,value}];
  smart.ready=true;
  return result;
}
