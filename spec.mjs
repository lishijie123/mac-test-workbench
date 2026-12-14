// 纵向接口规格表只是参考资料。只有用户在表单中明确提交的规则才可执行。
const isRecord = obj => obj !== null && typeof obj === 'object' && !Array.isArray(obj);
const allowedTypes = new Map(Object.entries({
  integer: 'integer', int: 'integer', string: 'string', object: 'object',
  number: 'number', boolean: 'boolean', bool: 'boolean', array: 'array'
}));
export const looksLikeRule = s => /断言|预期|期望|必须|应当|应为|应返回|应等于|只能|只允许|不得|不可为空|校验|验证|成功条件|业务条件|额外要求|应(?:不)?(?:大于|小于|包含|匹配|满足)|[<>!=]=|[<>]\s*[-+]?\d|[≥≤≠]|\b(?:assert|expect|expected|must|should)\b/i.test(s);
// 额外约束只在说明、标题等自然语言中识别，不能把 URL 的查询赋值当成断言。
const valueCondition = s => /(?:不能|不得|不可|不应)为|不允许为空|非空|固定(?:值|为)|需要?为|才(?:算|是)?成功|(?:等于|大于|小于)|=\s*(?:true\b|false\b|null\b|[-+]?\d|["'])/i.test(s);
const descriptionRule = s => looksLikeRule(s.replace(/验证码|校验码/g,'')) || valueCondition(s);
const known = new Set(['地址','接口说明','接口地址','API版本','后端对接人','请求方式','是否登录','请求头部','请求参数','入参规范','入参示例','响应参数','响应示例','使用备注']);
const empty = s => /^\s*(?:<br\s*\/?>\s*)*$/i.test(s || '');
const assert = (valid, message) => { if (!valid) throw Error(message); };
const strictKeys = (obj, names) => isRecord(obj) && Object.keys(obj).every(k => names.includes(k));
function samplePaths(text, data, safeTree) {
  // 仅用于建议路径。某些导出器把一行 JSON 切成相邻行内代码段。
  const normalized = text.replace(/`[\s\u00a0]*`/g,' ').replace(/"(?:[^"\\]|\\.)*"|\u00a0/g, s => s === '\u00a0' ? ' ' : s);
  const obj = data(normalized);
  safeTree(obj);
  assert(isRecord(obj), '响应示例不是 JSON 对象。');
  const paths = new Map();
  function walk(o, prefix = '') {
    for (const [key, value] of Object.entries(o)) {
      // 数组下标不能从示例推断。不可寻址的子树仍计入重名判断。
      const path = prefix !== null && /^[\p{L}\p{N}_-]+$/u.test(key) ? prefix + key : null;
      if (!Array.isArray(o)) paths.set(key, paths.has(key) || !path || path.length > 256 ? null : path);
      if (value && typeof value==='object') walk(value, !path || Array.isArray(value) ? null : path + '.');
    }
  }
  walk(obj);
  return {paths, example:normalized};
}

export function parseSpec(lines, options, {cells, validate, validatePath, dotPath, data, safeTree, UnsafeJson, invalidTitle},
    {offset=0, number, inspect}={}) {
  const top = lines.findIndex(s => s.trim() && !/^#{1,6}\s+/.test(s.trim()));
  if (top < 0 || !/^\|?\s*地址\s*\|/.test(lines[top].trim()) ||
      !lines.some(s => /^\|?\s*接口地址\s*\|/.test(s.trim()))) return null;
  const issues = [], notices = [], cases = [];
  const plan = {cases, issues, notices, format:'spec'};
  const first = offset + top + 1;
  const prefix = 'spec' + (number ?? '');
  let line = first;
  const issue = message => { if (issues.length < 60) issues.push({line, message}); };
  const notice = message => notices.push({line, message});
  try {
    const titles = lines.slice(0,top).filter(s => s.trim());
    assert(titles.length <= 1, '仅支持单一接口规格表，请拆分多个标题。');
    const title = titles[0]?.trim().replace(/^#{1,6}\s+/, '');
    const rows = new Map(), fields = [], descriptions = new Map();
    assert(cells(lines[top]).length === 2 && lines[top+1]?.includes('|') &&
      cells(lines[top+1]).length === 2 && cells(lines[top+1]).every(v=>/^:?-{2,}:?$/.test(v)),
      '请检查规格表的地址行与分隔行。');
    if (title) {
      line=offset+lines.indexOf(titles[0])+1;
      assert(!invalidTitle(title) && !valueCondition(title) && title.length<=256 && !/[\x00-\x1f\x7f]/.test(title),
        '规格标题无效或含未转换的请求或断言，请核对。');
      line=first;
    }
    assert(!looksLikeRule(cells(lines[top])[1]),'环境行可能含未转换的断言，请核对。');
    notice('环境地址仅供参考，未自动载入测试或正式地址。请从已授权的测试环境中选择。');
    let section = '', maxTail = 0;
    for (let i = top + 2; i < lines.length; i++) {
      line = offset+i+1;
      if (!lines[i].trim()) continue;
      assert(lines[i].includes('|'), '规格表外有未识别内容。请核对是否有额外断言或其他接口。');
      const [key, value, ...tail] = cells(lines[i]);
      if ([key, value, ...tail].every(empty)) continue;
      if (known.has(key)) {
        assert(key!=='地址' && !rows.has(key), '规格字段重复，请按单个接口导入。');
        section = key;
        if (['请求头部','请求参数','响应参数'].includes(key)) {
          maxTail=tail.length-1;
          assert(value==='参数名称' && tail[0]==='参数类型' && tail[1]==='参数说明' &&
            tail.slice(2).every(c=>empty(c) || ['默认值','是否必选','是否必填','版本变更日志'].includes(c)),
            '规格表列标题未识别，不会跳过未知断言。');
        } else {
          assert(tail.every(empty), '规格表含未识别的附加列，请核对。');
          if (!empty(value) && ['接口说明','入参规范','使用备注','API版本','后端对接人'].includes(key)) {
            assert(!descriptionRule(value),
              '说明中可能包含未转换的预期，需人工核对后再导入。');
            notice('说明性文字仅供阅读，不作为测试条件。');
          }
        }
        rows.set(key, {line, value: empty(value)?'':value}); continue;
      }
      assert(section==='响应参数', '发现未支持的请求参数、请求头或其他规格行，不能自动补齐。请改用标准用例。');
      assert(tail.slice(maxTail).every(empty), '响应参数含未识别的附加列，未生成用例。');
      const name = key.replace(/^\\?--/,'');
      const type = allowedTypes.get(value?.toLowerCase());
      assert(fields.length < 100 && type && /^[\p{L}\p{N}_-]{1,128}$/u.test(name) &&
        !['constructor','prototype','__proto__'].includes(name) &&
        !descriptionRule(key+' '+tail.join(' ')),
        '响应行格式、数量或类型不受支持，或含未转换的断言。');
      if (inspect) descriptions.set(line, tail[0] || '');
      fields.push({line, name, type, description:tail.filter(c=>!empty(c)).join(' · ')});
    }
    function get(key) {
      const entry=rows.get(key); line=entry?.line || first; return entry?.value || '';
    }
    const method=get('请求方式').toUpperCase().replace(/^HTTP\//, '');
    assert(method==='GET','此格式仅支持 GET；请将其他方法改为标准测试用例。');
    const path=get('接口地址');
    assert(!/[?{}]/.test(path), '请提供独立相对路径，查询参数请在入参示例中列出。');
    // 对草稿只验证方法、相对路径与名称；不填入任何默认预期。
    const request = {method, path, ...(title ? {name:title} : {})};
    const login=get('是否登录');
    assert(['是','否'].includes(login),'请明确是否需要登录（是／否）。');
    const example=get('入参示例');
    assert(!looksLikeRule(example),'入参示例含未确认的预期，请核对。');
    assert(/^url\?[^#\s]+$/i.test(example), '请提供 url?参数名=示例值 格式的查询示例。');
    const query = example.slice(4).split('&').map(pair => {
      const key=pair.match(/^([A-Za-z_][\w-]{0,63})=/)?.[1];
      assert(key, '查询参数名称不明确，请核对示例。');
      return key;
    });
    assert(query.length<=20 && new Set(query).size===query.length, '查询参数重复或超过 20 个。');
    const sample = get('响应示例');
    const sampleLine = line;
    let paths = new Map(), responseExample;
    if (sample) {
      try { ({paths,example:responseExample}=samplePaths(sample,data,safeTree)); }
      catch (err) {
        if (err instanceof UnsafeJson) throw err;
        assert(!descriptionRule(sample),'响应示例含无法转换的预期。');
        notice('示例无法准确解析，请手动核对每项字段路径。');
      }
    }
    line=rows.get('响应参数')?.line || first;
    assert(fields.length, '缺少响应参数说明。');
    const names = new Set();
    for (const f of fields) {
      if (names.has(f.name)) paths.delete(f.name);
      names.add(f.name);
    }
    for (const f of fields) f.path=paths.get(f.name) || '';
    // 与标准用例共用路径、字段名等验证。这里只保留已验证的元数据。
    line=rows.get('接口地址')?.line || first;
    validatePath(path);
    const spec=plan.spec={...request, line, login:login==='是', query, fields};
    // 仅供状态计划在本次解析中读取说明列和示例；不把示例或默认值附加到预览对象。
    if (inspect) inspect('spec-'+number,{descriptions, sampleLine, example:responseExample,
      queryExample:rows.get('入参示例'),
      prose:['接口说明','入参规范','使用备注','API版本','后端对接人']
        .filter(key=>rows.has(key)).map(key=>({key,...rows.get(key)}))
    });
    notice('字段释义、默认值、必填标记及版本信息仅供参考，不自动执行。');
    notice('查询参数值及响应示例不会自动套用。仅核对手动选择的字段；字段类型不等于业务值。');
    if (options===undefined) {
      if (number===undefined) issue('待补充：请确认 HTTP 状态、字段断言'+(spec.login?'和登录方式':'')+'，再选测试环境并填写运行时值。');
      return plan;
    }
    assert(strictKeys(options,['status','checks','auth','header']), '补充选项包含未知内容。');
    const {status,checks,auth,header}=options;
    assert(Number.isInteger(status) && status>=100 && status<=599,'请指定 HTTP 预期状态码。');
    assert(Array.isArray(checks) && checks.length && checks.length<=fields.length,'请至少选择一项响应字段检查。');
    const headers=Object.create(null);
    if (spec.login) {
      line=rows.get('是否登录').line;
      assert(auth==='bearer' || auth==='header','请选择登录方式。');
      if (auth==='bearer') {
        assert(!Object.hasOwn(options,'header'), 'Bearer 登录不支持另设请求头。');
        headers.Authorization='Bearer {{'+prefix+'Credential}}';
      }
      else {
        assert(typeof header==='string' && /^[\w-]{1,80}$/.test(header),'请提供有效的登录头名称。');
        assert(!['__proto__','constructor','prototype'].includes(header.toLowerCase()), '登录头名称为保留名，请更换。');
        headers[header]='{{'+prefix+'Credential}}';
      }
    } else assert(!auth && !header,'无需登录的接口不能携带登录配置。');
    const rules=[], seenLines=new Set(), seenPaths=new Set();
    for (const c of checks) {
      assert(strictKeys(c,['line','path','kind','value']),'字段检查包含未知内容。');
      const f=fields.find(v=>v.line===c.line);
      assert(f && !seenLines.has(f.line),'包含不存在或重复的响应行。');
      line=f.line;
      const key=dotPath(c.path);
      assert(key.split('.').at(-1)===f.name && !seenPaths.has(key),'路径重复或末段与字段名不一致。');
      seenLines.add(line); seenPaths.add(key);
      const rule={line, path:key, kind:c.kind};
      if (c.kind==='equals') {
        assert(typeof c.value==='string' && c.value.length>0 && c.value.length<=2048, '请填写明确的字段预期值。');
        assert(['string','number','integer','boolean'].includes(f.type),'仅支持基础类型的值比较。');
        if (f.type==='string') rule.value=c.value;
        else if (f.type==='boolean') {
          assert(['true','false'].includes(c.value),'布尔值请填写 true 或 false。');
          rule.value=c.value==='true';
        } else {
          const n=data(c.value);
          assert(Number.isFinite(n) && (f.type!=='integer' || Number.isSafeInteger(n)), '请填写符合字段类型的数字。');
          rule.value=n;
        }
      } else {
        assert(!Object.hasOwn(c,'value'),'非值断言不支持额外预期值。');
        assert(c.kind==='type' || c.kind==='exists','未知断言，请选择字段存在、类型或值匹配。');
        if (c.kind==='type') rule.type=f.type;
      }
      rules.push(rule);
    }
    line=spec.line;
    const suffix=query.map((k,i)=>k+'={{'+prefix+'Query'+i+'}}').join('&');
    const item=validate({...request, path:path+'?'+suffix, headers, expect:{status}},1);
    item.expect.rules=rules;
    cases.push(item);
  } catch (error) { issue(error.message); }
  return plan;
}
