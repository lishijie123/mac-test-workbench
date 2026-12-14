// 只读草稿：不保留地址来源、业务值、原文、联系人或示例内容，不生成任何可执行模板。
import {parseSafeJson} from './parser.mjs';

const sections = new Map([
  ['头部参数','headers'], ['请求头部','headers'], ['请求头','headers'], ['header','headers'], ['headers','headers'],
  ['请求参数','inputs'], ['入参','inputs'], ['请求体','body'], ['body','body'], ['body参数','body'],
  ['查询参数','query'], ['query','query'], ['query参数','query'],
  ['响应参数','fields'], ['返回参数','fields'], ['出参','fields']
]);
const types = new Map(Object.entries({
  integer:'integer',int:'integer',long:'integer',string:'string',object:'object',array:'array',
  list:'array',map:'object',number:'number',double:'number',float:'number',bool:'boolean',boolean:'boolean'
}));
const encrypted = /加密|解密|密文|密钥|秘钥|encrypt|decrypt|cipher|\b(?:AES|RSA|SM[24])\b/i;
const signature = /签名|验签|签章|signature|sign(?:Type|Key|Method|Param|Data|ed)|(?:^|[^a-z])sign(?:$|[^a-z])|hmac/i;
const dependency=/依赖(?:前|上)(?:一次|次|页)(?:请求|数据|响应)|(?:首次|第一次|首[页次]|上[一次页]|前[次页]|第一[页次]).{0,40}(?:返回|响应|时间|传入|结果)|(?:返回|响应).{0,20}(?:下次|下一页|后续)/;
const write = /写入|删除|修改|提交|支付|更新|发送|创建|注销/;
const safeHint = s => s.normalize('NFKC').replace(/[*_\x60]/g,'').replace(/(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g,'');
const credentials = /(?:^|[/_.-])(?:sk|ghp|gho|github_pat|bearer|temp_token|sessionid|eyJ)[-_]|[a-zA-Z0-9]{33,}|^[a-f0-9]{16,}$|(?:[A-Za-z0-9]+[-_]){4}/i;
const clean = s => s.replace(/<br\s*\/?>|&nbsp;/ig,' ').trim()
  .replace(/^(?:\*\*|__)(.+)(?:\*\*|__)$/,'$1').replace(/^\x60([^\x60]+)\x60$/,'$1').trim();
const cells = text => text.trim().replace(/^\||\|$/g,'').split('|').map(clean);
const compact = s => s.replace(/[\s*_\x60]/g,'').toLowerCase();
const blank = s => !s || /^[-—/]+$/.test(s);
const keyOK = key => !credentials.test(key) && /^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u.test(key) &&
  !/^(?:proto|__proto__|constructor|prototype)$|\d{7,}/i.test(key);
const methodOf = value => value.toUpperCase().replace(/^(?:HTTP\s*\/\s*)/,'');
const address = line => line.includes('|') && compact(cells(line)[0])==='地址';
const riskText = {
  write:'该接口可能改变数据，只生成草稿。',encrypted:'请求涉及加密，不能按普通明文请求处理。',
  signature:'请求涉及签名，不能自动构造签名。',auth:'文档要求登录，未取得测试身份。',
  path:'接口路径不一致或不能安全确定，需人工确认。',ambiguous:'部分说明或字段不能唯一定位，请按来源行核对。',
  cookie:'文档涉及 Cookie，需要核对测试身份；未读取或导入凭据。',dependency:'后续请求依赖前次响应，需先核对数据来源。',
  common:'文档引用公共入参规范，未读取外部内容。'
};

// 仅限制纵向规格，不改变已有标准用例格式。调用方仍须执行原有全部解析和授权检查。
export function isDraftOnly(documents) {
  return Array.isArray(documents) && documents.some(doc=>{
    if (typeof doc?.markdown!=='string') return false;
    const raw=safeHint(doc.markdown);
    const lines=doc.markdown.split(/\r\n?|\n/);
    if (!lines.some(address) || !lines.some(line=>/请求方式|响应参数|请求参数/.test(line) && line.includes('|'))) return false;
    if (encrypted.test(raw) || signature.test(raw) || signature.test(doc.markdown) || /cookie/i.test(raw) || dependency.test(raw) || lines.some(t=> /接口说明|使用备注|备注|接口名称/.test(t) && write.test(t))) return true;
    return lines.some(line=>{
      if (!line.includes('|')) return false;
      const [key,value='']=cells(line);
      return (compact(key)==='请求方式' && methodOf(value)!=='GET') ||
        (compact(key)==='地址' && !/^\|?\s*地址\s*\|/.test(line.trim()));
    });
  });
}

function route(addresses, relative) {
  const paths=[];
  for (const raw of addresses) {
    const row=raw.replace(/\[\s*\]\(https?:\/\/[^)\s]+\)/gi,'');
    const matches=row.match(/https?:\/\/[^\s<>()，；、|]+/gi) || [];
    if (matches.length!==(row.match(/https?:\/\//gi)||[]).length) return null;
    for (const text of matches) {
      let url;
      try { url=new URL(text); } catch { return null; }
      if (url.username || url.password || /[\\?#%]|\/\.{1,2}(?:\/|$)/.test(text)) return null;
      if (url.pathname!=='/' || !relative.length) paths.push(url.pathname);
    }
  }
  paths.push(...relative);
  const [path]=paths;
  if (new Set(paths).size!==1 || credentials.test(path) || !/^\/[a-zA-Z0-9_/-]{1,200}$/.test(path) ||
      /\/\/|\d{7,}|(?:token|credential|password|secret|cookie|api[-_]?key)|[a-zA-Z\d]{33,}/i.test(path)) return null;
  return path;
}

function flags(row, columns, section) {
  const text=row.join(' ');
  if (/待定|待确认|待核对|尚未|待补|未定|未知|暂定|可能|不确定|[?？]|条件|如果|当.+时|(?:不|非|未|无|不能|不可|不是|禁止|无需)固定|否则/.test(text))
    return {required:null,fixed:null};
  const declared=columns.findIndex(value=>/^(?:是否必填|是否必选|必填|必选|必传)$/.test(value));
  const marker=declared<0?'':row[declared];
  const yes=/^(是|true|Y|必填|必选|必传)$/i.test(marker);
  const no=/^(否|false|N|选填|非必填|可选)$/i.test(marker);
  const negative=no || /不必[填传选]|非必[填传选]|无需[填传]|选填|可选|不是必[填传选]/.test(text);
  const positive=yes || /(?:^|[^\p{L}]|参数|标识|字段)(?:必[填传选]|必须[填传])/u.test(text);
  const required=negative===positive?null:positive;
  // 只允许明确标注的加密模式小整数，不把样例、默认值或业务码转为规则。
  const fixed=section==='headers' && /加密(?:类型|方式|模式|算法)|encrypt(?:Type|Mode|Method)/i.test(text) && !/默认|示例|举例|可能|或|建议|例如|密钥|秘钥/.test(text) && (text.match(/固定|只能为/g)||[]).length===1
    ? text.match(/(?:固定(?:值)?(?:为|是|[:：=])?|只能为)\s*([0-9])(?=[\s。;；]|$)/) : null;
  return {required,fixed:fixed?Number(fixed[1]):null};
}

function markExample(value, fields, line, warn, response) {
  let root;
  try {
    root=parseSafeJson(value.replace(/<br\s*\/?>/ig,'\n').replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,''));
    if (!root || typeof root!=='object' || Array.isArray(root)) throw Error();
  } catch { warn(line); return; }
  for (const field of fields) {
    if (!field.path) continue;
    let node=root;
    const found=field.path.split('.').every(key=>{
      if (!node || typeof node!=='object' || Array.isArray(node) || !Object.hasOwn(node,key)) return false;
      node=node[key]; return true;
    });
    if (found) {
      field.example=true;field.exampleLine=line;
      const actual=Array.isArray(node)?'array':node===null?'null':typeof node;
      if (field.type && (field.type==='integer'?!Number.isSafeInteger(node):field.type!==actual)) warn(line);
    } else { warn(field.line); if (response) field.path=null; }
  }
}

const groups=['headers','query','body','inputs','fields'];
function readTable(rows,index,sourceIndex) {
  const id='draft-'+index, source='文档 '+(sourceIndex+1);
  const draft={id,source,sourceIndex,line:rows[0].line,name:'第 '+index+' 个接口',displayOnly:true,executable:false,
    method:null,path:null,login:null,headers:[],query:[],body:[],inputs:[],fields:[],
    riskCodes:[],risks:[],missing:[],candidates:[]};
  function risk(code) {
    if (!draft.riskCodes.includes(code)) { draft.riskCodes.push(code); draft.risks.push(riskText[code]); }
  }
  const manual=new Set();
  const warn=line=>{risk('ambiguous');manual.add(line);};
  let authLine=null;
  const methods=[],logins=[],relative=[],examples=[],addresses=[];
  let section='', columns=[], parents=[], total=0;
  const states=new Map(),dependencies=new Set();
  for (const {line,text} of rows) {
    if (!text.trim() || /^\s*[-|:\s]+\s*$/.test(text)) continue;
    if (/调用后端业务接口|后端接口清单|后端接口列表/.test(text)) { warn(line);break; }

    if (!text.includes('|') || text.length>16384) { section='';warn(line); continue; }
    const parts=cells(text);
    if (blank(parts[0])) parts.shift();
    if (parts.every(blank)) continue;
    const label=compact(parts[0]);
    const hint=safeHint(text);
    if (!/^(?:地址|接口地址|响应示例|返回示例|入参示例|请求示例|api版本|后端对接人|联系人|对接人|后端联系人)$/.test(label)) {
      const prose=hint.replace(/https?:\/\/[^\s)>|]+/ig,'');
      if (encrypted.test(prose)) risk('encrypted');
      if (signature.test(prose)) risk('signature');
      if (/cookie/i.test(prose)) risk('cookie');
      if (/入参规范|公共规范|请求规范/.test(prose)) risk('common');
      if (dependency.test(prose)) {risk('dependency');dependencies.add(line);}
    }
    if (/^(?:请求示例|入参示例)$/.test(label) && /\bcookie\s*[:：]/i.test(hint)) risk('cookie');
    const values=parts.slice(1).filter(v=>!blank(v)), value=values.join(' ');
    if (sections.has(label)) {
      section=sections.get(label);columns=parts.slice(1);parents=[];
      if (!value || !/^(?:参数名称|参数名|字段名称|字段名|名称|name)$/i.test(columns[0]) || columns.slice(1).some(c=>/^(?:参数名称|参数名|字段名称|字段名|名称|name)$/i.test(c))) { warn(line);section=''; }
      continue;
    }
    if (label==='地址') { section='';addresses.push(value); continue; }
    if (label==='接口地址'||label==='接口路径') {
      if (/^https?:\/\//i.test(value)) addresses.push(value); else relative.push(value);
      continue;
    }
    if (label==='请求方式') {
      section='';const method=methodOf(value);
      methods.push(method);
      if (['POST','PATCH','DELETE','PUT'].includes(method)) risk('write');
      continue;
    }
    if (label==='是否登录') { section='';logins.push(value);authLine=line;continue; }
    if (/^(?:入参规范|公共规范|请求规范)$/.test(label)) { section=''; continue; }
    if (/^(?:响应示例|返回示例|入参示例|请求示例)$/.test(label)) {
      examples.push({line,value,response:/响应|返回/.test(label)}); section='';continue;
    }
    if (/^(?:接口说明|使用备注|备注|api版本|后端对接人|接口名称|联系人|对接人|负责人|版本说明|后端联系人|联系人员|开发人员|开发者|示例|参考链接|示例说明|入参说明|文档链接|接口备注|请求头示例|注意事项)$/.test(label)) {
      section='';
      if (write.test(value)) risk('write');
      if (/必须|应当|预期|断言|要求|需要/.test(value)) warn(line);
      continue;
    }
    if (!section || ++total>300 || blank(parts[0]) || (parts.length<2 && columns.length>1) || /https?:\/\//i.test(parts[0])) { warn(line);continue; }
    const indent=parts[0].match(/^(?:\.{2,}|…+|(?:\\?-)+)/)?.[0].length || 0;
    const key=clean(parts[0].slice(indent));
    if (!keyOK(key) || /^(?:参数名称|字段名称|参数类型|参数说明)$/.test(key)) {warn(line);continue;}
    const typeIndex=columns.findIndex(c=>/^(?:参数类型|字段类型|类型)$/.test(c));
    const type=types.get(parts[typeIndex<0?1:typeIndex]?.toLowerCase()) || null;
    while (parents.length && parents.at(-1).indent>=indent) parents.pop();
    const parent=parents.at(-1);
    const path=indent===0?key:parent?.type==='object' && parent.path && parents.length<20?parent.path+'.'+key:null;
    if (!path) warn(line);
    const {required,fixed}=flags(parts,columns,section);
    const declaredType=parts[typeIndex<0?1:typeIndex];
    if (declaredType && !blank(declaredType) && !type) warn(line);
    const defaultColumn=columns.findIndex(c=>/^默认(?:值|参数)?$/.test(c));
    const rawDefault=parts[defaultColumn];
    const defaultCandidate=section!=='fields' && /^(?:page(?:Size|Index|Num|No|Number|Limit)?|size|limit|perPage|页码|每页数量)$/i.test(key) &&
      /^(?:[1-9]\d?|100)$/.test(rawDefault)?Number(rawDefault):null;
    const description=parts[columns.findIndex(c=>/说明|描述|备注/.test(c))] || '';
    if (section==='fields' && !/URL|示例|可能|不确定|如果|[?？]/i.test(description)) {
      const labels=[...description.matchAll(/(?:^|[^\d.])([0-9])\s*(?:[=：:\-、]|代表|表示|为)\s*[\p{L}]/gu)].map(m=>Number(m[1]));
      if (labels.length>1 && labels.length===new Set(labels).size) states.set(line,labels);
    }
    if (/如果|当.+时|满足|条件|依赖|必须|待确认|[?？]/.test(description)) warn(line);
    const field={name:key,path,type,line,required,defaultCandidate,example:false,exampleLine:null,rules:[]};
    if (required!==null) field.rules.push({kind:'required',value:required,line});
    if (fixed!==null) field.rules.push({kind:'fixed',value:fixed,line});
    draft[section].push(field);
    parents.push({indent,path,type});
  }

  if (methods.length===1 && /^(GET|POST|HEAD|DELETE|PUT|PATCH)$/.test(methods[0])) draft.method=methods[0];
  if (logins.length===1 && ['是','否'].includes(logins[0])) draft.login=logins[0]==='是';
  draft.path=route(addresses,relative);
  if (!draft.path) risk('path');
  if (draft.login) risk('auth');
  if (!draft.method || draft.login===null || !draft.fields.length) risk('ambiguous');

  for (const section of groups) {
    const names=new Set(), repeated=new Set();
    for (const f of draft[section]) {
      if (names.has(f.path)) repeated.add(f.path);
      names.add(f.path);
    }
    for (const f of draft[section]) {
      const parts=f.path?.split('.');
      if (parts?.some((_,i)=>repeated.has(parts.slice(0,i+1).join('.')))) { f.path=null;warn(f.line); }
    }
  }
  for (const entry of examples) {
    if (examples.length>2 || examples.filter(e=>e.response===entry.response).length>1) {warn(entry.line); continue;}
    const target=entry.response?draft.fields:[...draft.inputs,...draft.query,...draft.body];
    markExample(entry.value,target,entry.line,warn,entry.response);
  }
  draft.missing.push('已授权的测试环境','HTTP 与业务预期');
  if (!draft.method) draft.missing.push('请求方法');
  if (!draft.path) draft.missing.push('唯一相对路径');
  if (draft.login===null) draft.missing.push('是否需要登录');
  if (draft.login) draft.missing.push('已授权的测试身份');
  if (draft.inputs.length) draft.missing.push('参数在查询串还是请求体');
  if (groups.slice(0,4).some(k=>draft[k].length)) draft.missing.push('本次测试的请求数据');
  if (draft.riskCodes.includes('write')) draft.missing.push('隔离测试数据与恢复方案');
  if (draft.riskCodes.includes('encrypted')) draft.missing.push('获准使用的加密配置');
  if (draft.riskCodes.includes('signature')) draft.missing.push('获准使用的签名配置');
  if (draft.riskCodes.includes('cookie')) draft.missing.push('Cookie 对应的测试身份与适用范围');
  if (draft.riskCodes.includes('dependency')) draft.missing.push('后续请求的数据来源与传递方式');
  if (draft.riskCodes.includes('common')) draft.missing.push('公共规范中的参数与规则');

  const add=(kind,origin,section,path,line,name,reason)=>draft.candidates.push({
    id:id+'-point-'+(draft.candidates.length+1),kind,origin,section,path,line,name,reason
  });
  if (draft.login) add('auth','manual',null,null,authLine,'登录身份检查（待核对）','需要明确测试身份与预期；未使用任何凭据。');
  for (const section of groups) for (const f of draft[section]) {
    if (f.defaultCandidate!==null) add('default','example',section,f.path,f.line,f.name+' · 文档默认值 '+f.defaultCandidate,'仅为参数建议，不自动采用。');
    for (const code of states.get(f.line)||[]) add('state','manual',section,f.path,f.line,f.name+' · 状态 '+code+'（待核对）','需核对字段位置、前置条件和预期，尚未验证。');
    for (const rule of f.rules) {
      const desc=rule.kind==='fixed'?'固定为 '+rule.value:rule.value?'必填':'可选';
      add(rule.kind,'explicit',section,f.path,f.line,f.name+' · '+desc,'仅记录明确规则，尚未验证。');
    }
    add(f.type?'type':'exists','structure',section,f.path,f.line,f.name+' · '+(f.type||'字段'),
      '仅有字段结构，尚未确认检查条件。');
    if (f.example) add('example','example',section,f.path,f.exampleLine,f.name+' · 示例参考','示例不能作为预期，未验证。');
  }
  for (const line of [...dependencies].slice(0,30)) add('dependency','manual',null,null,line,'后续请求需前次数据','需核对前一次响应和下一次请求的对应关系。');
  for (const line of [...manual].slice(0,30))
    add('manual','manual',null,null,line,'第 '+line+' 行待核对','该行存在未能安全确定的说明、结构或示例。');
  return draft;
}

export function parseDraftPlan(documents) {
  const result={format:'draft-plan',displayOnly:true,executable:false,drafts:[],issues:[],cases:[]};
  const issue=(sourceIndex,line,message)=>result.issues.push({source:'文档 '+(sourceIndex+1),sourceIndex,line,message});
  if (!Array.isArray(documents) || !documents.length || documents.length>50) {
    issue(0,1,'请选择 1 至 50 份规格文档。'); return result;
  }
  let bytes=0;
  for (const [index,doc] of documents.entries()) {
    if (!doc || typeof doc.markdown!=='string' || typeof doc.name!=='string' || !doc.name.trim() || doc.name.length>255 || /[\\/\x00-\x1f\x7f]/.test(doc.name) ||
        Object.keys(doc).some(k=>k!=='name' && k!=='markdown') ||
        (bytes+=new TextEncoder().encode(doc.markdown).length)>512*1024) {
      issue(index,1,'仅支持文件名与 Markdown 正文，合计不超过 512 KiB。'); break;
    }
    const lines=doc.markdown.replace(/^\uFEFF/,'').split(/\r\n?|\n/);
    const starts=[];
    for (const [i,line] of lines.entries()) if (address(line)) { starts.push(i); if (starts.length>50) { issue(index,i+1,'一次仅支持 50 个接口。');return result; } }
    if (!starts.length) issue(index,1,'未找到以地址开头的纵向接口表。');
    for (const [i,start] of starts.entries()) {
      if (result.drafts.length>=50) { issue(index,start+1,'一次仅支持 50 个接口。');return result; }
      const rows=lines.slice(start,starts[i+1]).map((text,n)=>({line:start+n+1,text}));
      const draft=readTable(rows,result.drafts.length+1,index);
      if (!draft.method && !draft.fields.length && !draft.inputs.length && !draft.headers.length)
        issue(index,start+1,'未能识别请求方法或字段，请核对表格。');
      else result.drafts.push(draft);
    }
  }
  return result;
}
