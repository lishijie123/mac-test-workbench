// Web 用例是数据，不执行文档中的脚本、表达式或自定义选择器。
const actions = new Map([
  ['打开', 'goto'], ['填写', 'fill'], ['点击', 'click'],
  ['断言文本', 'assertText'], ['断言可见', 'assertVisible'], ['断言网址', 'assertUrl'],
]);
for (const name of [...actions.values()]) actions.set(name.toLowerCase(), name);
const assertions = new Set(['assertVisible', 'assertText', 'assertUrl']);
const roles = new Set(['button', 'link', 'checkbox', 'radio', 'textbox', 'heading', 'tab',
  'menuitem', 'option', 'combobox', 'switch', 'searchbox', 'listitem', 'row', 'cell']);
export const isWebRole = role => roles.has(role);
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const variables = /\{\{([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/g;
const requireThat = (ok, message) => { if (!ok) throw new Error(message); };
const record = x => !!x && typeof x === 'object' && !Array.isArray(x);
const text = (x, max) => typeof x === 'string' && x.length <= max && x.trim() &&
  !/[\u0000-\u001f\u007f]/.test(x);
const plain = (x, max) => text(x, max) && !/\{\{|\}\}/.test(x);
function only(obj, allowed) {
  requireThat(record(obj) && Object.keys(obj).every(k => allowed.includes(k)),
    '字段不正确，允许的字段：' + allowed.join('、') + '。');
}

export function isWebPath(path) {
  if (typeof path !== 'string' || path.length > 2048 || !path.startsWith('/') ||
      /[\s\\#\u0000-\u001f\u007f]|%(?:25|2f|5c|3f|23)/i.test(path)) return false;
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return false; }
  return !/(?:\/\/|[\u0000-\u001f\u007f\\#:<>{}"'\x60]|(?:^|\/)\.{1,2}(?:\/|\?|$))/.test(decoded) &&
    !/[?&](?:next|redirect(?:_?uri|_?url)?|return(?:_?url|_?to)?|continue|url|target)=/i.test(decoded);
}

export function validateStep(s) {
  requireThat(record(s) && typeof s.action === 'string' && actions.get(s.action.toLowerCase()) === s.action,
    '仅支持 goto、fill、click、assertVisible、assertText、assertUrl。');
  const { action, path, locator, value } = s;
  if (action === 'goto' || action === 'assertUrl') {
    only(s, ['action', 'path']);
    requireThat(isWebPath(path), '请使用以单个 / 开头的站内相对路径，不要包含域名、跳转、变量或脚本。');
    return { action, path };
  }
  const hasValue = action === 'fill' || action === 'assertText';
  only(s, hasValue ? ['action', 'locator', 'value'] : ['action', 'locator']);
  requireThat(record(locator) && ['testId', 'label', 'text', 'role'].includes(locator.kind) &&
    plain(locator.value, 256), '请明确填写定位方式 testId、label、text 或 role，以及非空的定位名称。');
  only(locator, locator.kind === 'role' ? ['kind', 'role', 'value'] : ['kind', 'value']);
  if (locator.kind === 'role') {
    requireThat(isWebRole(locator.role),
      '角色定位请使用 role:button:新增 这样的格式。');
  }
  if (!hasValue) return { action, locator };
  requireThat(text(value, 4096), '填写内容或预期文本必须为非空字符串。');
  if (action === 'fill') {
    const rest = value.replace(variables, (_, key) => {
      requireThat(!forbidden.has(key), '变量名不可用。');
      return '';
    });
    requireThat(!/[{}]/.test(rest), '变量请使用 {{name}} 格式。');
  } else requireThat(plain(value, 4096), '仅填写内容可以使用变量。');
  return { action, locator, value };
}

function markdownStep(line) {
  const input = line.replace(/^(?:[-*+]|\d{1,3}[.)、])\s+/, '');
  const parts = /^(\S+)\s+(.+)$/.exec(input);
  const action = parts && actions.get(parts[1].toLowerCase());
  requireThat(action, '未识别该步骤。支持打开、填写、点击、断言可见、断言文本、断言网址。');
  const arg = parts[2].trim();
  if (action === 'goto' || action === 'assertUrl') return { action, path: arg };
  const hasValue = action === 'fill' || action === 'assertText';
  const split = arg.indexOf('=');
  requireThat(hasValue === (split >= 0), hasValue ? '请用 = 分隔定位信息和内容。' : '该步骤不需要 = 或内容。');
  const selector = (hasValue ? arg.slice(0, split) : arg).trim();
  const match = /^(testId|label|text|role)[:：](.+)$/.exec(selector);
  requireThat(match, '缺少定位方式，例如 label:测试任务、role:button:新增。');
  const [, kind, target] = match;
  let locator = { kind, value: target.trim() };
  if (kind === 'role') {
    const m = /^([a-z][a-z0-9]{0,31})[:：](.+)$/.exec(target.trim());
    requireThat(m, '角色定位请使用 role:button:新增 这样的格式。');
    locator = { kind, role: m[1], value: m[2].trim() };
  }
  return hasValue ? { action, locator, value: arg.slice(split + 1).trim() } : { action, locator };
}

// JSON.parse 会静默覆盖重复键。校验 JSON 语法后，再逐对象检查键名（包括转义键）。
function readJson(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('JSON 格式有误，请检查括号、引号和逗号。'); }
  const scopes = [];
  for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '}') scopes.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      requireThat(!scopes.at(-1).has(key), 'JSON 中有重复字段，请移除重复项。');
      scopes.at(-1).add(key);
    }
  }
  if (!Array.isArray(parsed)) only(parsed, ['cases']);
  const rows = Array.isArray(parsed) ? parsed : parsed.cases;
  requireThat(Array.isArray(rows) && rows.length, '请提供非空 JSON 数组或 {"cases":[...]}。');
  return rows;
}

export function parseWebMarkdown(source) {
  const cases = [], issues = [], ids = new Set();
  let format = 'markdown';
  // 任一错误都禁止整批运行，避免对未识别的步骤报成功。
  const done = () => ({ cases: issues.length ? [] : cases, issues, format });
  const issue = (line, message) => issues.push({ line, message });
  if (typeof source !== 'string' || Buffer.byteLength(source) > 512 * 1024) {
    issue(1, '请提供不超过 512 KiB 的 Markdown 文本。');
    return done();
  }
  const lines = source.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  const rows = [];
  let current, titleSeen = false;
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1, s = lines[i].trim();
    if (!s) continue;
    if (!titleSeen && !rows.length && /^#\s+\S/.test(s)) { titleSeen = true; continue; }
    if (/^(?:\x60{3}|~~~)/.test(s)) {
      const fence = /^(\x60{3}|~~~)(?:json|application\/json)?$/i.exec(s);
      if (!fence || rows.length) { issue(line, '只支持一个独立 JSON 数据块，不支持脚本或混合步骤。'); break; }
      format = 'json';
      const start = ++i;
      while (i < lines.length && lines[i].trim() !== fence[1]) i++;
      if (i === lines.length) { issue(line, 'JSON 代码块未闭合。'); break; }
      try {
        const batch = readJson(lines.slice(start, i).join('\n'));
        requireThat(batch.length <= 20, '每批最多 20 条用例。');
        for (const data of batch) rows.push({ data, line: start + 1 });
      } catch (e) { issue(start + 1, e.message); }
      for (i++; i < lines.length; i++) if (lines[i].trim()) { issue(i + 1, 'JSON 块后有未解析的内容。'); break; }
      break;
    }
    if (/^##\s+\S/.test(s)) {
      if (rows.length === 20) { issue(line, '每批最多 20 条用例。'); break; }
      current = { data: { name: s.slice(2).trim(), steps: [] }, line, stepLines: [] };
      rows.push(current);
    } else {
      if (!current) { issue(line, '请先使用“## 用例名称”，或提供 JSON 用例代码块。'); break; }
      if (current.stepLines.length === 30) { issue(line, '每条用例最多 30 步。'); break; }
      try {
        current.data.steps.push(markdownStep(s));
        current.stepLines.push(line);
      } catch (e) { issue(line, e.message); break; }
    }
  }
  if (issues.length) return done();
  if (!rows.length) { issue(1, '未找到 Web 测试用例。'); return done(); }
  for (const [index, { data, line, stepLines }] of rows.entries()) {
    let at = line, context = '用例 ' + (index + 1);
    try {
      only(data, ['id', 'name', 'steps']);
      const { id = 'web-' + (index + 1), name, steps } = data;
      requireThat(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id) &&
        !forbidden.has(id) && !ids.has(id), '用例编号无效或重复。');
      ids.add(id);
      requireThat(plain(name, 256), '请提供非空的用例名称。');
      requireThat(Array.isArray(steps) && steps.length && steps.length <= 30, '每条用例需要 1 到 30 步。');
      const clean = steps.map((step, j) => {
        at = stepLines?.[j] ?? line;
        context = '用例 ' + (index + 1) + '，第 ' + (j + 1) + ' 步';
        const result = validateStep(step);
        if (!j) requireThat(result.action === 'goto', '第一步必须打开站内路径，如“打开 /”。');
        if (j === steps.length - 1) requireThat(assertions.has(result.action), '每条用例必须以明确的断言结束。');
        return result;
      });
      cases.push({ id, name, steps: clean });
    } catch (e) { issue(at, context + '：' + e.message); }
  }
  return done();
}
