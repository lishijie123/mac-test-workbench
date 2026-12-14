// 状态候选只来自已通过规格校验的文档，不解析测试响应，不持久化示例、身份或凭据。
import {parseSpecBatch} from './spec-batch.mjs';
import {validateCase} from './parser.mjs';

const codeField = /^(?:status|status_?code|code|biz_?code|result_?code)$/i;
const statusHint = /状态|是否|标志|标记|开关|枚举|\d\s*[:：=/]|(?:status|flag|state)$/i;
const signedOut = /^(?:未登录|未登陆|请先登录|需要登录)$/;
const successLabel = /^(成功|正常|已登录|登录成功|请求成功)$/;
const uncertain = /不一定|可能|举例|示例|例如|比如|或许|暂定|待定|不确定|不代表|不表示|[?？]|HTTP/i;
const record = o => o && typeof o==='object' && !Array.isArray(o);
const only = (o, keys) => record(o) && Object.keys(o).every(k=>keys.includes(k));

// 限定为短业务码和成对的整数开关；只接受整段可解释的值表，不在自由描述中截取局部条件。
function valuePairs(description, isCode) {
  if (description.length>256 || uncertain.test(description)) return [];
  const text=description.replace(/<br\s*\/?>/ig,'，').trim().replace(/[。；;]$/,'').trim();
  const start=text.search(/\d/);
  if (start<0) return [];
  const prefix=text.slice(0,start).trim();
  if (!/^[\p{L}_\s]{0,48}[:：，,]?\s*[（(]?$/u.test(prefix)) return [];
  if (isCode && !/^(?:状态码?|业务(?:状态码?|码)|返回码|返回值|响应码|status|code)?[:：，,(（]?$/i.test(prefix.replace(/\s/g,''))) return [];
  let body=text.slice(start);
  if (/[（(]$/.test(prefix)) {
    if (!/[）)]$/.test(body)) return [];
    body=body.slice(0,-1).trim();
  }
  const pairs=[];
  const pair=/(\d{1,6})\s*(?:=|:|：|-|表示|代表|为)?\s*([\p{L}]{1,24})/uy;
  const separator=/[\s,，、;；/]+/y;
  while (pair.lastIndex<body.length) {
    const match=pair.exec(body);
    if (!match || pairs.length>=12) return [];
    pairs.push({code:match[1],label:match[2]});
    if (pair.lastIndex===body.length) break;
    separator.lastIndex=pair.lastIndex;
    if (!separator.test(body)) return [];
    pair.lastIndex=separator.lastIndex;
  }
  if (new Set(pairs.map(p=>p.code)).size!==pairs.length ||
      new Set(pairs.map(p=>p.label)).size!==pairs.length) return [];
  if (isCode) {
    if (pairs.filter(p=>signedOut.test(p.label)).length>1) return [];
    return pairs;
  }
  if (pairs.some(p=>/登录|登陆|认证/.test(p.label))) return [];
  return pairs.length===2 && pairs.map(p=>p.code).sort().join(',')==='0,1' ? pairs : [];
}

function addScenario(plan, spec, field, expected, label, line, role, origin='explicit', exampleGuard=false) {
  const n=plan.scenarios.length+1;
  const login=role!=='anonymous';
  const sample=origin==='example';
  const tag=(plan.specs.length>1?spec.id+':':'')+field.path+'='+JSON.stringify(expected);
  const precondition=!login ? '本次不携带任何登录凭据。' : sample
    ? '先核对示例是否可作为成功预期，再指定有效测试身份。'
    : '请准备符合「'+label+'」的测试身份或前置数据，并人工确认。';
  plan.scenarios.push({
    id:'scenario-'+n, specId:spec.id, source:spec.source, sourceIndex:spec.sourceIndex,
    line, fieldLine:field.line, name:sample?'成功示例（待核对）':field.name+' · '+label,
    method:spec.method, path:spec.path, query:spec.query,
    queryKeys:spec.query.map((_,i)=>'scenario'+n+'Query'+i),
    login, credentialKey:login?'scenario'+n+'Credential':null, authMode:login?'identity':'none',
    role, origin, field:{path:field.path,type:field.type,expected}, precondition,
    requiredTags:role==='enum' ? [tag] : [], status:null,
    missing:['HTTP 预期状态码','确认检查点','查询参数',...(login?['身份和前置数据','登录凭据']:[]),
      ...(sample || exampleGuard?['确认示例可作为预期']:[])]
  });
}

// 仅对已通过重复键、深度和数值范围校验的示例再取原始词元。
// Number 可能把小数舍入到整数，或把极小值变为 0；按十进制小数位核实数学整数。
// 缺少原始词元的运行环境不建议数值示例，不影响旧版结构检查。
function sampleCode(example, path) {
  const root=JSON.parse(example, (_, value, context)=>{
    if (typeof value!=='number') return value;
    const raw=context?.source;
    if (!raw || raw.startsWith('-') || !Number.isSafeInteger(value)) return null;
    const [mantissa, exponent='0']=raw.split(/[eE]/);
    const [whole, fraction='']=mantissa.split('.');
    const digits=whole+fraction;
    const decimals=fraction.length-Number(exponent);
    if (decimals>0 && /[1-9]/.test(digits.slice(-decimals))) return null;
    return value;
  });
  return path.split('.').reduce((v,k)=>v?.[k],root);
}

function scan(plan, spec, {descriptions, sampleLine, example}) {
  const manual=(line,message)=>plan.manual.push({
    specId:spec.id,source:spec.source,sourceIndex:spec.sourceIndex,line,message
  });
  const codes=spec.fields.filter(f=>codeField.test(f.name));
  const business=codes.length===1 ? codes[0] : null;
  const queryAuth=spec.query.some(key=>/token|session|password|authorization|cookie|credential|api[_-]?key/i.test(key));
  let guard;
  // 先核对唯一业务码，未登录码与 HTTP 状态彼此无关；不能只排除未登录就当作成功。
  if (spec.login && !queryAuth && business?.path && ['string','integer'].includes(business.type)) {
    const {line,type,path}=business;
    const text=descriptions.get(line);
    const states=valuePairs(text,true);
    const typed=code=>type==='string'?code:Number(code);
    const anonymous=states.find(p=>signedOut.test(p.label));
    const success=states.filter(p=>successLabel.test(p.label));
    const uncertainCodes=states.some(p=>!signedOut.test(p.label) && !successLabel.test(p.label));
    if (type==='integer' && states.some(p=>String(Number(p.code))!==p.code)) {
      manual(line,'数值与业务码字段类型不一致。');
    } else {
      if (anonymous) addScenario(plan,spec,business,typed(anonymous.code),anonymous.label,line,'anonymous');
      if (uncertainCodes || success.length>1 || !states.length) {
        manual(line,'业务码含未识别、冲突或不明确的状态，请人工核对。');
      } else if (success.length===1) {
        addScenario(plan,spec,business,typed(success[0].code),success[0].label,line,'success');
        guard='explicit';
      } else if (anonymous) {
        const value=sampleCode(example,path);
        const valid=type==='string'?typeof value==='string':Number.isSafeInteger(value);
        if (valid && /^\d{1,6}$/.test(String(value)) && value!==typed(anonymous.code)) {
          addScenario(plan,spec,business,value,'',sampleLine,'success','example');
          guard='example';
        } else manual(sampleLine,'示例缺少可单独确认的成功业务码。');
      }
    }
  } else for (const code of codes) manual(code.line,'业务码路径、登录要求或类型不明确，不自动生成状态。');

  for (const field of spec.fields) {
    const {name, path, type, line}=field;
    if (codeField.test(name)) continue;
    const text=descriptions.get(line);
    if (!path) {
      manual(line,'没有唯一响应路径，本字段未生成状态检查。');
      continue;
    }
    if (!statusHint.test(name+' '+text)) continue;
    if (!guard) {
      manual(line,'无明确或可确认的成功业务码，不能区分有效身份和默认返回值。');
      continue;
    }
    const pairs=type==='integer' ? valuePairs(text,false) : [];
    if (!pairs.length) {
      manual(line,'状态说明或字段类型不明确，未自动拆分。');
      continue;
    }
    for (const {code,label} of pairs) {
      addScenario(plan,spec,field,Number(code),label,line,'enum','explicit',guard==='example');
    }
  }
}

function makeCase(scene, option, needsExample) {
  const {id,method,login,field,line,query,queryKeys,credentialKey}=scene;
  const allowed=['id','status','confirmed'];
  if (needsExample) allowed.push('exampleConfirmed');
  if (login) allowed.push('identity','auth',...(option.auth==='header'?['header']:[]));
  if (!only(option,allowed) || option.confirmed!==true)
    throw Error('请逐项确认状态检查，不能修改文档推导的路径、类型或业务值。');
  if (needsExample && option.exampleConfirmed!==true)
    throw Error('仅来自示例的状态必须单独确认后才可测试。');
  const headers=Object.create(null);
  if (login) {
    if (typeof option.identity!=='string' || !option.identity.trim() || option.identity.length>128 ||
        /[\x00-\x1f\x7f]/.test(option.identity)) throw Error('请指定已确认前置条件的测试身份。');
    if (option.auth==='bearer') headers.Authorization='Bearer {{'+credentialKey+'}}';
    else if (option.auth==='header' && typeof option.header==='string' && /^[\w-]{1,80}$/.test(option.header))
      headers[option.header]='{{'+credentialKey+'}}';
    else throw Error('请为测试身份选择有效的登录方式。');
  }
  const path=scene.path+'?'+query.map((k,i)=>k+'={{'+queryKeys[i]+'}}').join('&');
  const item=validateCase({id,method,path,headers,name:scene.name,expect:{status:option.status}},1);
  item.expect.rules=[{kind:'equals',line,path:field.path,value:field.expected}];
  return item;
}

// 预览不传 options。执行前只接收按原文顺序排列的确认项，所有规则均重读原文生成。
// 认证凭据、查询值、授权目标和身份标签的实际匹配由服务在发送前另行核对。
export function parseScenarioPlan(documents, scenarioOptions, inspect) {
  const metadata=new Map();
  const {specs,issues,notices}=parseSpecBatch(documents,undefined,(id,data)=>{
    metadata.set(id,data);
    if (inspect) inspect(id,data);
  });
  const plan={format:'scenario-plan',specs,scenarios:[],manual:[],cases:[],issues,notices};
  if (issues.length) return plan;
  for (const spec of specs) scan(plan,spec,metadata.get(spec.id));
  if (scenarioOptions===undefined) return plan;
  let current;
  try {
    if (!Array.isArray(scenarioOptions) || !scenarioOptions.length || scenarioOptions.length>50)
      throw Error('请明确选择 1 至 50 个状态检查。');
    const exampleGuards=new Set(plan.scenarios.filter(s=>s.origin==='example').map(s=>s.specId));
    let last=-1;
    for (const option of scenarioOptions) {
      const index=plan.scenarios.findIndex(s=>s.id===option?.id);
      current=plan.scenarios[index];
      if (index<=last) throw Error('状态编号无效、重复或顺序错误，请重新核对。');
      plan.cases.push(makeCase(current,option,current.login && exampleGuards.has(current.specId)));
      last=index;
    }
  } catch (err) {
    issues.push({source:current?.source??'',sourceIndex:current?.sourceIndex??0,line:current?.line??1,
      ...(current?{id:current.id}:{}),message:err.message});
    plan.cases.length=0;
  }
  return plan;
}
