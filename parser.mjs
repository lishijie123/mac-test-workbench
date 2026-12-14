import {parseSpec} from './spec.mjs';
// 只把文档当数据读取，不求值、不执行代码块，也不发起请求。
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const reservedHeaders = new Set([
  'host', 'connection', 'keep-alive', 'content-length', 'transfer-encoding',
  'forwarded', 'x-http-method-override', 'x-method-override', 'x-original-url', 'x-rewrite-url', 'accept-encoding',
  'upgrade', 'trailer', 'te', 'expect', 'proxy-authorization', 'proxy-connection',
]);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const controls = /[\u0000-\u001f\u007f]/;
const variable = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const fields = {
  id: ['用例编号', '编号', 'id', 'case id'],
  name: ['用例', '用例名称', '接口名称', '名称', '标题', 'name', 'title', 'case'],
  request: ['接口', '请求', 'request', 'endpoint'],
  method: ['请求方式', '请求方法', '请求类型', '方法', 'method', 'http method'],
  path: ['接口路径', '接口地址', '接口url', '请求地址', '请求路径', '请求url', '地址', '路径', 'url', 'path'],
  headers: ['请求头', '请求头部', 'headers', 'header', 'request headers'],
  body: ['请求体', '请求体示例', '请求参数', '请求报文', '请求body', 'body', 'request body'],
  status: ['预期状态码', '期望状态码', '预期状态', '预期http状态码', '预期响应码', '状态码', '响应状态码', 'http状态码', 'status', 'status code', 'expected status', 'expected status code'],
  expect: ['预期', '期望', '预期结果', '期望结果', '预期响应', 'expect', 'expected', 'expected result'],
  json: ['json断言', '响应断言', '预期json', '期望json', 'json', 'expect.json', 'expected json', 'assertions'],
  contains: ['响应包含', '结果包含', '包含文本', '包含', 'contains', 'expect.contains'],
  extract: ['提取变量', '保存变量', '变量提取', '提取', 'extract'],
};
const normalize = s => s.toLowerCase().replace(/[\s_*-]/g, '');
const labels = new Map(Object.entries(fields).flatMap(([key, aliases]) =>
  aliases.map(name => [normalize(name), key])));
const unwrap = s => s.trim().replace(/^`(.*)`$/, '$1').trim();
const check = (ok, message) => { if (!ok) throw new Error(message); };
export const safeNumber = n => Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n));
export const numberError = '数字超出安全范围，长 ID 请使用带双引号的字符串。';
export class UnsafeJson extends Error {}

export function parseSafeJson(text) {
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw new Error('JSON 格式不正确，请检查引号、逗号和括号。'); }
  // 在合法 JSON 的原始词元中排除字符串里的数字；按对象检查解码后的键。
  // 不能只遍历 JSON.parse 的结果：它会覆盖重复键，也可能舍入长 ID。
  const objects = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const t = token[0];
    if (t === '{') objects.push(new Set());
    else if (t === '}') objects.pop();
    else if (t[0] !== '"') {
      if (!safeNumber(Number(t))) throw new UnsafeJson(numberError);
    } else {
      let i = token.index + t.length;
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text[i] !== ':') continue;
      const name = JSON.parse(t), keys = objects.at(-1);
      if (keys.has(name)) throw new UnsafeJson('JSON 对象有重复字段，请合并后再执行。');
      keys.add(name);
    }
  }
  return parsed;
}
const data = parseSafeJson;
function safeTree(value, depth = 0) {
  check(depth <= 24, 'JSON 嵌套超过 24 层。');
  if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      check(!forbidden.has(key), 'JSON 含不安全的字段名。');
      check(!/\{\{|\}\}/.test(key), 'JSON 对象键不支持变量模板，请使用固定字段名。');
      safeTree(v, depth + 1);
    }
  } else if (typeof value === 'number') {
    check(safeNumber(value), numberError);
  }
}
function only(obj, names, message) {
  check(object(obj) && Object.keys(obj).every(key => names.includes(key)), message);
}
function dotPath(s) {
  check(typeof s === 'string' && s.length <= 256, '请填写 JSON 点路径，如 data.id。');
  const path = s.replace(/^\$\./, '').replace(/\[(\d+)\]/g, '.$1');
  check(path.split('.').every(k => /^[\p{L}\p{N}_-]+$/u.test(k) && !forbidden.has(k)),
    'JSON 路径无效，请使用 data.id 或 data.items.0.name 这样的点路径。');
  return path;
}
function validatePath(path) {
  check(typeof path === 'string' && path.startsWith('/') && path.length <= 4096 &&
    !path.includes('//') && !/[\s\\#\u0000-\u001f\u007f]/.test(path) &&
    !/%(?![a-f0-9]{2})|%(?:00|0a|0d|5c)/i.test(path) &&
    !/%2f|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path.split('?')[0]),
    '请输入以单个 / 开头的同域相对路径，不能用完整网址、双斜线或路径跳转。');
}
function validate(raw, index) {
  safeTree(raw);
  only(raw, ['id', 'name', 'method', 'path', 'headers', 'body', 'expect', 'extract'],
    '用例必须是 JSON 对象，且不能包含未知字段（如脚本、重定向选项）。');
  const { path, expect } = raw;
  check(typeof raw.method === 'string' && methods.has(raw.method.toUpperCase()),
    '缺少或不支持请求方法。请指定 GET、HEAD、POST、PUT、PATCH 或 DELETE。');
  const method = raw.method.toUpperCase();
  validatePath(path);
  check(object(expect) && Number.isInteger(expect.status) && expect.status >= 100 && expect.status <= 599,
    '请明确填写预期 HTTP 状态码，如 200。');
  only(expect, ['status', 'json', 'contains'], '预期结果只支持 status、json 和 contains。');
  const { id = 'case-' + index, name = method + ' ' + path.split('?')[0], headers = {} } = raw;
  check(typeof id === 'string' && !!id.trim() && !controls.test(id) && id.length <= 80 && !forbidden.has(id), '用例编号无效。');
  check(typeof name === 'string' && !!name.trim() && name.length <= 256 && !controls.test(name), '用例名称无效。');
  check(object(headers) && Object.keys(headers).length <= 50, '请求头必须是 JSON 对象，最多 50 项。');
  const seen = new Set();
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    check(/^[A-Za-z0-9_-]+$/.test(k) && !forbidden.has(lower) && !reservedHeaders.has(lower) && !/^(proxy-|x-forwarded-)/.test(lower) && !seen.has(lower)
      && typeof v === 'string' && !controls.test(v), '请求头名称重复、受限，或值不是单行字符串。');
    seen.add(lower);
  }
  const result = { id, name, method, path, headers, expect: { status: expect.status } };
  if (Object.hasOwn(raw, 'body')) {
    check(method !== 'GET' && method !== 'HEAD', 'GET 和 HEAD 不支持请求体，请将参数放入路径查询串。');
    result.body = raw.body;
  }
  if (Object.hasOwn(expect, 'json')) {
    check(object(expect.json) && Object.keys(expect.json).length > 0, 'JSON 断言应为点路径到期望值的非空对象。');
    const pairs = Object.entries(expect.json).map(([key, value]) => [dotPath(key), value]);
    result.expect.json = Object.fromEntries(pairs);
    check(Object.keys(result.expect.json).length === pairs.length, 'JSON 断言路径重复。');
  }
  if (Object.hasOwn(expect, 'contains')) {
    check(typeof expect.contains === 'string' && expect.contains.length, '请填写响应应包含的非空文本。');
    result.expect.contains = expect.contains;
  }
  if (Object.hasOwn(raw, 'extract')) {
    check(object(raw.extract), '提取变量应为变量名到 JSON 点路径的对象。');
    result.extract = Object.fromEntries(Object.entries(raw.extract).map(([key, value]) => {
      check(variable.test(key), '变量名请使用字母、数字、下划线，不以数字开头。');
      return [key, dotPath(value)];
    }));
  }
  return result;
}

export {validate as validateCase};

const endpoint = /^(GET|HEAD|PUT|POST|DELETE|PATCH|OPTIONS|TRACE|CONNECT)\s+(\S+)$/i;
// 普通标题里也会出现“验证码”“状态校验”“双断言”和冒号。
// 只拦截明确的字段、比较条件或断言指令，不套用规格说明的宽泛关键词。
function directiveHeading(name) {
  const label = name.match(/^([^:：]+)[:：]\s*(.*)$/);
  if (label && (labels.has(normalize(label[1])) ||
      /断言|^(?:业务|字段|结果|响应|json)?(?:校验|验证)$|^响应|返回值|业务规则|请求头|授权头|字段|^x-|^authorization$|^cookie$/i.test(label[1].trim()) ||
      /^(?:[{"\[]|-?\d|\b(?:true|false|null|Bearer|Basic)\b)/i.test(label[2]))) return true;
  return /[=<>≥≤≠]|预期|期望|必须|应当|应为|应返回|应等于|只能|只允许|不得|不可为空|成功条件|业务条件|额外要求|应(?:不)?(?:大于|小于|包含|匹配|满足)|\b(?:assert|expect|expected|must|should)\b/i.test(name) ||
    /^(?:业务|字段|响应|结果|json)\s*(?:校验|验证)(?:\s|$)/i.test(name) ||
    /^(?:(?:业务|响应|字段|json\s*)?断言|请求头|请求体|请求参数|提取变量|状态码|响应包含|body\b|headers?\b|status\b|json\b|contains\b|extract\b)/i.test(name);
}
function assign(raw, field, value) {
  function put(obj, k, v) {
    check(!Object.hasOwn(obj, k), '字段重复，请用不同的 Markdown 标题分隔用例。');
    obj[k] = v;
  }
  if (field === 'request' || field === 'path') {
    const m = value.match(endpoint);
    if (m) put(raw, 'method', m[1]);
    put(raw, 'path', m ? unwrap(m[2]) : value);
  } else if (field === 'status' || field === 'expect') {
    if (field === 'expect' && value.startsWith('{')) {
      const expected = data(value);
      only(expected, ['status', 'json', 'contains'], '预期结果对象只支持 status、json 和 contains。');
      for (const [k, v] of Object.entries(expected)) put(raw.expect ??= {}, k, v);
    } else {
      const m = value.match(/^(?:(?:HTTP(?:\/[\d.]+)?|(?:HTTP\s*)?状态码|status(?: code)?)\s*[:：=]?\s*)?(\d{3})$/i);
      check(m, '预期状态码请单独写为三位数，业务断言请另用“JSON 断言”。');
      put(raw.expect ??= {}, 'status', Number(m[1]));
    }
  } else if (field === 'json' || field === 'contains') {
    put(raw.expect ??= {}, field, field === 'json' ? data(value) : value);
  } else {
    put(raw, field, ['headers', 'body', 'extract'].includes(field) ? data(value) : value);
  }
}
const cells = s => s.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(x => unwrap(x.replaceAll('\\|', '|')));
const clean = s => s.trim().replace(/^[-*+]\s+/, '').replace(/^\*\*([^*]{1,50})\*\*/, '$1').trim();

// 单表和批量导入共用同一套约束，不在分段时重写 Markdown 或响应行号。
export function parseSpecSection(lines, options, context) {
  return parseSpec(lines, options, {
    cells, validate, validatePath, dotPath, data, safeTree, UnsafeJson,
    invalidTitle: name => {
      // 标题仅在校验时去除内联强调与反引号，展示仍沿用原文。
      const plain = name.replace(/[*_~\x60]/g,'').trim().replace(/\s+#+$/,'').trim();
      return !plain || endpoint.test(plain) || directiveHeading(plain) || plain.includes('|');
    }
  }, context);
}

export function parseMarkdown(markdown, specOptions) {
  const cases = [], issues = [], notices = [], formats = new Set(), ids = new Set();
  const issue = (line, message) => { if (issues.length < 60) issues.push({ line, message }); };
  const notice = (line, message) => { if (notices.length < 100) notices.push({ line, message }); };
  const done = () => ({ cases, issues, notices, format: formats.size > 1 ? 'mixed' : formats.values().next().value || 'markdown' });
  if (typeof markdown !== 'string' || !markdown.trim() || Buffer.byteLength(markdown) > 512 * 1024) {
    issue(1, '请提供非空的 Markdown 文档，大小不超过 512 KiB。');
    return done();
  }
  let count = 0;
  function append(raw, line, format) {
    formats.add(format);
    if (++count > 50) {
      if (count === 51) { cases.length = 0; issue(line, '用例数超过 50，请拆分文档后再执行。'); }
      return;
    }
    try {
      const item = validate(raw, count);
      check(!ids.has(item.id), '用例编号重复。');
      ids.add(item.id);
      cases.push(item);
      if (!item.expect.json && !item.expect.contains)
        notice(line, '此用例仅检查 HTTP 状态码，不判断业务结果。');
    } catch (err) { issue(line, err.message); }
  }

  let titleLine = 0, level = 0, title = '', raw = {}, start = 0, bad = false, pending;
  function fail(line, message) { bad = true; issue(line, message); }
  function flush(nextLevel = 0) {
    if (title && !start && !bad && nextLevel <= level)
      issue(titleLine, '此标题下未识别到用例，请补充请求和预期或移除空标题。');
    titleLine = level = 0;
    if (pending) fail(pending.line, '字段缺少内容，请补充字段值或 JSON 代码块。');
    if (start && !bad) {
      if (title && !Object.hasOwn(raw, 'name')) raw.name = title;
      append(raw, start, 'markdown');
    }
    raw = {}; bad = false; start = 0; title = ''; pending = null;
  }
  function set(field, value, line) {
    start ||= line;
    if (pending) fail(pending.line, '字段缺少内容。');
    pending = null;
    if (!value) { pending = { field, line }; return; }
    try { assign(raw, field, value); } catch (err) { fail(line, err.message); }
  }

  const lines = markdown.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  const spec = parseSpecSection(lines, specOptions);
  if (spec) return spec;
  if (specOptions !== undefined) { issue(1, "当前文档与补充规则不匹配，请重新导入。"); return done(); }
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const s = clean(lines[i]);
    if (!s) continue;
    const fence = s.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const [, marks, lang] = fence;
      const close = new RegExp('^' + marks[0] + '{' + marks.length + ',}$');
      const first = ++i;
      while (i < lines.length && !close.test(lines[i].trim())) i++;
      if (i >= lines.length) { fail(line, '代码块未闭合。'); break; }
      if (!/^(json|application\/json)?$/i.test(lang.trim())) {
        fail(line, '不执行脚本或其他代码块。请只保留 JSON 数据块。');
        continue;
      }
      const text = lines.slice(first, i).join('\n').trim();
      if (pending) {
        const field = pending.field;
        pending = null;
        set(field, text, line);
        continue;
      }
      try {
        const obj = data(text);
        if (start) {
          // 未标注用途的请求/响应示例可能混淆，必须让用户明确指定。
          fail(line, '请在 JSON 块前注明“请求体：”“请求头：”或“JSON 断言：”。');
        } else {
          const array = Array.isArray(obj) ? obj : obj?.cases;
          check(Array.isArray(array) && array.length, '请使用非空的用例数组或 {"cases":[...]}。');
          if (!Array.isArray(obj)) only(obj, ['cases'], '用例集合仅允许 cases 字段。');
          for (const row of array) append(row, line, 'json');
          title = '';
        }
      } catch (err) { fail(line, err.message); }
      continue;
    }

    if (s.includes('|') && lines[i + 1]?.includes('|') && cells(lines[i + 1]).every(c => /^:?-{2,}:?$/.test(c))) {
      const keys = cells(s).map(k => labels.get(normalize(k)));
      {
        flush(7); i++;
        if (!keys.some(k => ['request', 'method', 'path'].includes(k)) ||
            keys.includes(undefined) || new Set(keys).size !== keys.length ||
            keys.length !== cells(lines[i]).length) {
          issue(line, '表格缺少请求列、列名未识别或重复，或分隔列数不符。请核对用例表。');
          while (lines[i + 1]?.includes('|')) i++;
          continue;
        }
        if (!lines[i + 1]?.includes('|')) issue(line, '用例表没有数据行。');
        while (lines[i + 1]?.includes('|')) {
          const values = cells(lines[++i]), row = {};
          try {
            check(values.length === keys.length, '用例表的列数不一致。');
            values.forEach((v, j) => { if (v) assign(row, keys[j], v); });
            append(row, i + 1, 'markdown');
          } catch (err) { issue(i + 1, err.message); }
        }
        continue;
      }
    }

    const heading = s.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      const name = unwrap(clean(heading[1]));
      const sub = labels.get(normalize(name.replace(/[:：]$/, '')));
      if (start && ['body', 'headers', 'expect', 'json', 'extract', 'contains', 'status'].includes(sub)) {
        set(sub, '', line);
      } else if (!endpoint.test(name) && (sub || directiveHeading(name))) {
        fail(line, '标题疑似包含字段或断言，不能当作分组。请去掉标题标记，改为单独的“字段：值”行。');
      } else {
        const depth = s.match(/^#+/)[0].length;
        flush(depth);
        if (endpoint.test(name)) set('request', name, line);
        else { title = name; titleLine = line; level = depth; }
      }
      continue;
    }
    const label = s.match(/^([^:：]{1,48})[:：]\s*(.*)$/);
    if (label && labels.has(normalize(label[1]))) {
      set(labels.get(normalize(label[1])), unwrap(label[2]), line);
    } else if (endpoint.test(unwrap(s))) {
      set('request', unwrap(s), line);
    } else if (label && !s.startsWith('{') && !s.startsWith('[') && !s.startsWith('"')) {
      if (!pending && /^(说明|备注|描述|note|description)$/i.test(label[1].trim()))
        notice(line, '说明或备注仅供阅读，不参与执行。');
      else fail(line, '未识别的字段。请使用支持的字段，业务结果请写为“JSON 断言”或“响应包含”。');
    } else if (pending) {
      const field = pending.field;
      pending = null;
      set(field, unwrap(s), line);
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(s)) {
      continue;
    } else if (!start && !count && level <= 1 && !/^(?:[-*+]|\d+[.)])\s/.test(lines[i].trim()) &&
               !/[|:：=]|断言|预期|期望|必须|应当|校验|验证|\b(?:GET|POST|PUT|DELETE|PATCH|HEAD|assert|expect)\b/i.test(s)) {
      notice(line, '文档前言仅供阅读，不参与执行。');
    } else {
      fail(line, '本行未识别，未执行。请改写为支持的字段；普通说明请用“备注：”标明。');
    }
  }
  flush();
  if (!cases.length && !issues.length) issue(1, '没有识别到接口，请填写请求方法、路径和预期状态码。');
  return done();
}
