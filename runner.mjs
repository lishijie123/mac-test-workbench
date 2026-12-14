import { request as httpRequest, validateHeaderName, validateHeaderValue } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

import { parseSafeJson, UnsafeJson, safeNumber, numberError } from './parser.mjs';

const MAX_CASES = 50, MAX_BYTES = 1024 * 1024;
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const unsafeHeader = /^(?:host|connection|content-length|transfer-encoding|upgrade|te|trailer|proxy-.*|forwarded|x-forwarded-.*|x-http-method(?:-override)?|x-method-override|x-original-url|x-rewrite-url|expect|accept-encoding|keep-alive)$/i;
const sensitive = /token|pass(?:word|wd|code)?|secret|authorization|cookie|credential|api[-_]?key|session|signature|private[-_]?key|access[-_]?key|密码|口令|密钥|令牌|验证码/i;
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isScalar = x => typeof x === 'string' || typeof x === 'boolean' || safeNumber(x);
const isVariable = k => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && !forbidden.has(k);
const MASK = '••••';

export function allowedHeaderName(name) {
  return !unsafeHeader.test(name) && !forbidden.has(name.toLowerCase());
}

class Blocked extends Error {}
function requireSafe(condition, message) {
  if (!condition) throw new Blocked(message);
}

export function validateBaseUrl(baseUrl) {
  const reason = '测试地址只能是 HTTP(S) 协议、主机和可选端口，不能包含路径、认证信息、查询或片段。';
  requireSafe(typeof baseUrl === 'string' && /^https?:\/\/[^\s/?#@\\]+\/?$/i.test(baseUrl), reason);
  let url;
  try { url = new URL(baseUrl); } catch { throw new Blocked(reason); }
  requireSafe(url.pathname === '/' && !url.username && !url.password, reason);
  return url.origin;
}

function target(origin, path) {
  const reason = '只允许当前测试地址内以单个 / 开头的路径，不能包含跳转、片段或相对目录。';
  requireSafe(typeof path === 'string' && path.length <= 8192 && /^\/(?!\/)/.test(path)
    && !/[\\#\x00-\x20\x7f]/.test(path), reason);
  const pathname = path.split('?')[0];
  requireSafe(!pathname.includes('//') && !/%(?:2f|5c|00|0a|0d)/i.test(pathname)
    && !pathname.replace(/%2e/gi, '.').split('/').some(x => x === '.' || x === '..'), reason);
  let url;
  try { url = new URL(path, origin); } catch { throw new Blocked(reason); }
  requireSafe(url.origin === origin && !url.username && !url.password && !url.hash, reason);
  return url;
}

function fieldPath(key) {
  requireSafe(typeof key === 'string' && key.length <= 256, 'JSON 字段路径无效。');
  if (key === '$') return [];
  const fields = key.replace(/\[(\d+)\]/g, '.$1').replace(/^\$?\./, '').split('.');
  requireSafe(fields.every(f => /^[\p{L}\p{N}_-]+$/u.test(f) && !forbidden.has(f)), 'JSON 字段路径无效。');
  return fields;
}

function readField(value, fields) {
  for (const key of fields) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

// Never evaluate expressions, follow variable indirection or interpolate object keys.
function substitute(input, vars, mode = 'json', depth = 0) {
  requireSafe(depth <= 32, '请求数据嵌套过深。');
  if (typeof input === 'string') {
    const lookup = key => {
      requireSafe(isVariable(key), '变量名无效。');
      requireSafe(vars.has(key), '缺少变量 ' + key + '，请检查配置或前序用例。');
      return vars.get(key);
    };
    const expression = /\{\{\s*([^{}\s]+)\s*\}\}/g;
    const full = /^\{\{\s*([^{}\s]+)\s*\}\}$/.exec(input);
    if (mode === 'json' && full) return lookup(full[1]);
    requireSafe(!/\{\{|\}\}/.test(input.replace(expression, '')), '变量占位符格式无效。');
    return input.replace(expression, (_, key) => {
      const value = String(lookup(key));
      return mode === 'path' ? encodeURIComponent(value) : value;
    });
  }
  if (Array.isArray(input)) return input.map(v => substitute(v, vars, mode, depth + 1));
  if (isObject(input)) return Object.fromEntries(Object.entries(input).map(([k, v]) => {
    requireSafe(!forbidden.has(k), '不支持此对象字段名。');
    requireSafe(!/\{\{|\}\}/.test(k), 'JSON 对象键不支持变量模板，请使用固定字段名。');
    return [k, substitute(v, vars, mode, depth + 1)];
  }));
  if (typeof input === 'number') requireSafe(safeNumber(input), numberError);
  requireSafe(input === null || isScalar(input), '请使用合法的 JSON 值。');
  return input;
}

function prepareRequest(item, origin, vars, allowWrite) {
  const method = item.method;
  const readOnly = method === 'GET' || method === 'HEAD';
  requireSafe(readOnly || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method), '不支持此请求方法。');
  requireSafe(readOnly || allowWrite === true, '仅执行只读用例。写请求需要明确开启。');
  requireSafe(!readOnly || item.body === undefined, 'GET 和 HEAD 不支持请求体。');
  target(origin, item.path);
  const url = target(origin, substitute(item.path, vars, 'path'));
  const headers = Object.create(null);
  requireSafe(item.headers === undefined || isObject(item.headers), '请求头必须是对象。');
  for (const [key, value] of Object.entries(item.headers ?? {})) {
    const name = key.toLowerCase();
    requireSafe(allowedHeaderName(name) && !Object.hasOwn(headers, name), '不允许此请求头或重复请求头。');
    requireSafe(typeof value === 'string', '请求头的值必须是字符串。');
    const text = substitute(value, vars, 'text');
    try { validateHeaderName(name); validateHeaderValue(name, text); }
    catch { throw new Blocked('请求头的名称或值无效。'); }
    headers[name] = text;
  }
  let body;
  if (item.body !== undefined) {
    body = JSON.stringify(substitute(item.body, vars));
    requireSafe(Buffer.byteLength(body) <= MAX_BYTES, '请求体超过 1 MiB。');
    headers['content-type'] ??= 'application/json; charset=utf-8';
    headers['content-length'] = String(Buffer.byteLength(body));
  }
  return { method, url, headers, body };
}

function prepare(item, origin, vars, allowWrite, businessOnly=false) {
  const request = prepareRequest(item, origin, vars, allowWrite);
  const e = item.expect;
  if (businessOnly) {
    requireSafe(item.method==='GET' && e?.status===null && Array.isArray(e.rules) && e.rules.length &&
      e.rules.every(r=>r?.kind==='equals') && !item.extract && !e.json && e.contains===undefined,
      '向导仅支持明确业务条件的只读状态检查。');
  } else requireSafe(Number.isInteger(e?.status) && e.status >= 100 && e.status <= 599, '缺少有效的预期 HTTP 状态码。');
  requireSafe(e.json === undefined || isObject(e.json), 'JSON 断言应为字段和值的映射。');
  requireSafe(e.contains === undefined || (typeof e.contains === 'string' && e.contains.length > 0), '文本断言不能为空。');
  const assertions = Object.entries(e.json ?? {}).map(([key, value]) => [key, fieldPath(key), substitute(value, vars)]);
  const rules = e.rules ?? [];
  requireSafe(Array.isArray(rules) && rules.length<=100,'字段检查格式错误。');
  const fieldRules = rules.map(rule => {
    if (typeof rule?.value === 'number') requireSafe(safeNumber(rule.value), numberError);
    requireSafe(isObject(rule) && ['exists','type','equals'].includes(rule.kind) &&
      (rule.kind !== 'type' || ['boolean','string','number','object','array','integer'].includes(rule.type)) &&
      (rule.kind !== 'equals' || isScalar(rule.value)), '字段检查无效。');
    return {...rule, fields:fieldPath(rule.path)};
  });
  const contains = e.contains === undefined ? undefined : substitute(e.contains, vars, 'text');
  requireSafe(contains !== '', '文本断言不能为空。');
  requireSafe(item.extract === undefined || isObject(item.extract), '变量提取规则必须是对象。');
  const extract = Object.entries(item.extract ?? {}).map(([key, field]) => {
    requireSafe(isVariable(key), '提取变量名无效。');
    return [key, fieldPath(field)];
  });
  return { ...request, status: e.status, assertions, fieldRules, contains, extract };
}

// Native requests do not follow redirects or maintain a cookie jar. The deadline
// includes DNS resolution and reading the last response byte, not just idle time.
async function send(plan, timeoutMs, signal, strictJson = false) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const request = plan.url.protocol === 'https:' ? httpsRequest : httpRequest;
  const response = await new Promise((resolve, reject) => {
    const req = request(plan.url, {
      method: plan.method, headers: plan.headers, agent: false, signal: abort
    }, resolve);
    req.on('error', reject);
    req.end(plan.body);
  });
  const status = response.statusCode;
  try {
    if ([300, 301, 302, 303, 305, 307, 308].includes(status) ||
      (status >= 300 && status < 400 && response.headers.location !== undefined))
      return { httpStatus: status, status: 'blocked', message: '已拦截重定向，未跟随跳转。' };
    if (strictJson && (status===204 || status===205))
      return {httpStatus:status,status:'blocked',message:'HTTP 不应包含响应正文，无法判定业务状态。'};
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) return { httpStatus: status, status: 'error', message: '响应超过 1 MiB，已停止读取。' };
      chunks.push(chunk);
    }
    const types = response.headersDistinct['content-type'];
    if (strictJson) {
      const jsonType = /^application\/(?:[a-z0-9][a-z0-9!#$&^_.+-]*\+)?json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
      if (types?.length !== 1 || !jsonType.test(types[0].trim()))
        return {httpStatus:status, status:'error', message:'响应未明确声明 JSON 类型，无法核对业务状态。'};
      try { return {httpStatus:status, text:new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))}; }
      catch { return {httpStatus:status,status:'error',message:'响应不是有效的 UTF-8。'}; }
    }
    const plain = types?.length === 1 && types[0].split(';', 1)[0].trim().toLowerCase() === 'text/plain';
    return { httpStatus: status, plain, text: Buffer.concat(chunks).toString('utf8') };
  } catch (error) {
    if (abort.aborted) throw abort.reason;
    throw error;
  } finally {
    response.destroy();
  }
}

function redactor(values) {
  const secrets = new Set();
  for (const value of values) {
    if (!isScalar(value) || String(value) === '') continue;
    secrets.add(String(value));
    try { secrets.add(encodeURIComponent(String(value))); } catch { /* malformed Unicode */ }
  }
  return text => {
    let out = String(text);
    for (const secret of secrets) if (out.includes(secret)) out = out.replaceAll(secret, MASK);
    return out.replace(/\b(?:Bearer|Basic)\s+\S+/gi, MASK);
  };
}

// 状态枚举按精确整数核对。JSON.parse 会把非整数 0.999999999999999999 舍入 1、
// 把极小数舍入 0。检查合法 JSON 的原始数字词元；字符串文本与准确的 1.0、1e0 不受影响。
function checkStateIntegers(text) {
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token[0]==='"' || !/[.eE]/.test(token) || !Number.isInteger(Number(token))) continue;
    const [base,exponent='0']=token.split(/[eE]/);
    const [whole,fraction='']=base.replace(/^-/,'').split('.');
    const digits=whole+fraction, places=fraction.length-Number(exponent);
    if (places>0 && /[1-9]/.test(digits.slice(-places)))
      throw new UnsafeJson('响应数字被舍入成整数，无法准确验证状态。');
  }
}

// 智能首测与严格用例共用同源、变量编码和网络限制，但不伪造 HTTP 预期。
// 请求模板由服务端重建；只向结果层交付文档中出现过的短业务码和类型。
export function prepareObservation({baseUrl,path,headers,variables,field,knownCodes}) {
  const plan=prepareRequest({method:'GET',path,headers},validateBaseUrl(baseUrl),new Map(Object.entries(variables)),false);
  const parts=field===undefined?null:fieldPath(field);
  return async (timeoutMs,signal)=>{
    let response;
    try {
      requireSafe(!signal?.aborted,'已停止。');
      response=await send(plan,timeoutMs,signal,true);
    } catch (error) { return {reason:problem(error).message}; }
    const {httpStatus,status,message,text}=response;
    if (status) return {httpStatus,reason:message};
    try {
      const data=parseSafeJson(text);
      checkStateIntegers(text);
      if (!isObject(data)) return {httpStatus,reason:'响应不是 JSON 对象，无法核对业务状态。'};
      if (!parts) return {httpStatus};
      const value=readField(data,parts);
      const type=value===undefined?'missing':value===null?'null':Array.isArray(value)?'array':typeof value;
      const listed=(type==='string' || type==='number') && /^\d{1,6}$/.test(String(value)) &&
        knownCodes.some(code=>String(code)===String(value));
      return {httpStatus,actualType:type,actual:listed?value:type==='missing'?'〈缺失〉':'〈未匹配〉'};
    } catch { return {httpStatus,reason:'响应 JSON 无效、字段重复或数字精度不安全。'}; }
  };
}

// A report is shareable without including raw response text or a copy of the
// request. Show JSON shape and booleans/numbers, not arbitrary string contents.
function evaluate(plan, response, vars, exactStates) {
  if (response.status) return response;
  const { text, httpStatus } = response;
  let data;
  // 只在经授权的登录状态向导里允许无 HTTP 预期；异常状态不能参与业务比对。
  if (plan.status===null && !(httpStatus>=200 && httpStatus<300))
    return {httpStatus,status:'blocked',message:'HTTP 不是 2xx，未判定登录后的业务状态。'};
  const checks = plan.status===null ? [] : [{ label: 'HTTP 状态码', passed: httpStatus === plan.status, expected: plan.status, actual: httpStatus }];
  // 仅明确标记为纯文本、且没有 JSON 断言或提取时，原文无需按 JSON 数字解读。
  const textOnly = response.plain && !plan.assertions.length && !plan.fieldRules.length && !plan.extract.length;
  try {
    if (!textOnly) data = parseSafeJson(text);
    if (exactStates && !textOnly) checkStateIntegers(text);
  } catch (err) {
    // 非 JSON 文本仍可做文本检查；歧义 JSON 不参与断言或变量提取。
    if (plan.status===null) return {httpStatus,status:'error',message:'响应 JSON 无效、字段重复或数字精度不安全。'};
    if (err instanceof UnsafeJson) {
      checks.push({label:'响应 JSON 有效性', passed:false});
      return {httpStatus, checks, status:'failed', message:'响应校验失败：' + err.message};
    }
  }
  const pending = plan.extract.map(([name, fields]) => [name, readField(data, fields)]);
  const redact = redactor([...vars.values(), ...pending.map(([, value]) => value)]);
  const show = (value, depth = 0) => {
    if (value === undefined) return '〈缺失〉';
    if (typeof value === 'string') return '〈文本〉';
    if (value === null) return null;
    if (isScalar(value)) return redact(value) === String(value) ? value : MASK;
    if (depth >= 4) return '…';
    if (Array.isArray(value)) return value.slice(0, 3).map(v => show(v, depth + 1));
    return Object.fromEntries(Object.keys(value).slice(0, 12).map(k => [
      redact(k.slice(0, 64)), sensitive.test(k) ? MASK : show(value[k], depth + 1)
    ]));
  };
  for (const [key, fields, expected] of plan.assertions) {
    const actual = readField(data, fields);
    const masked = sensitive.test(key);
    checks.push({
      label: 'JSON · ' + redact(key),
      passed: actual !== undefined && isDeepStrictEqual(actual, expected),
      expected: masked ? MASK : show(expected), actual: masked ? MASK : show(actual)
    });
  }
  for (const rule of plan.fieldRules) {
    const v = readField(data, rule.fields);
    const type = v===undefined?'缺失':v===null?'null':Array.isArray(v)?'array':typeof v;
    const label = 'JSON · 第 ' + rule.line + ' 行 · ' + redact(rule.path);
    if (rule.kind==='exists') checks.push({label:label+' 存在',passed:v!==undefined,expected:'存在',actual:v===undefined?'缺失':'存在'});
    else if (rule.kind==='type') {
      const actual = rule.type==='integer' && Number.isSafeInteger(v) ? 'integer' : type;
      checks.push({label:label+' 类型',passed:actual===rule.type,expected:rule.type,actual});
    } else {
      const hidden = sensitive.test(rule.path);
      checks.push({label:label+' 值',passed:isDeepStrictEqual(v,rule.value),
        expected:hidden?MASK:show(rule.value),actual:hidden?MASK:show(v)});
    }
  }
  if (plan.contains !== undefined) checks.push({ label: '包含指定文本', passed: text.includes(plan.contains) });
  for (const [name, value] of pending) {
    checks.push({ label: '提取变量 · ' + name, passed: isScalar(value) && value !== '' && String(value).length <= 8192 });
  }
  const failures = checks.filter(c => !c.passed);
  if (!failures.length) for (const [name, value] of pending) vars.set(name, value);
  const responsePreview = data === undefined ? (text ? '正文已隐藏。' : '空响应') : JSON.stringify(show(data), null, 2);
  return {
    httpStatus, checks, status: failures.length ? 'failed' : 'passed',
    message: failures.length ? failures.map(c => c.label).join('、') + ' 未通过' : '全部检查通过',
    responsePreview: responsePreview.length > 1500 ? responsePreview.slice(0, 1500) + '…' : responsePreview
  };
}

function problem(error) {
  if (error instanceof Blocked) return { status: 'blocked', message: error.message };
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError')
    return { status: 'error', message: '请求超时或已中止。' };
  const reasons = {
    ECONNREFUSED: '测试服务拒绝连接。', ENOTFOUND: '无法解析测试地址。', ECONNRESET: '测试服务中断了连接。',
    ERR_TLS_CERT_ALTNAME_INVALID: '测试服务的证书与地址不匹配。', CERT_HAS_EXPIRED: '测试服务的证书已过期。'
  };
  return { status: 'error', message: reasons[error?.code] ?? '请求失败，请检查测试服务、网络或证书。' };
}

// Before any authorized mutation, check the entire ordered selection without I/O.
// Stand-ins only establish availability; actual extraction is still required at runtime.
function preflightWrites(cases, origin, vars) {
  if (!cases.some(item => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(item?.method))) return;
  const declared = new Map(vars);
  for (const [index, item] of cases.entries()) {
    try {
      requireSafe(isObject(item), '用例格式无效。');
      const plan = prepare(item, origin, declared, true);
      for (const [name] of plan.extract) declared.set(name, 'x');
    } catch (error) {
      const reason = error instanceof Blocked ? error.message : '请检查请求、变量与断言格式。';
      throw new Blocked('整批未发送：所选第 ' + (index + 1) + ' 条用例预检失败。' + reason);
    }
  }
}

// 所有查询值和凭据均已显式提供，按实际编码后的 URL 和请求头做整批预检，不发包。
export function preflightSpecBatch(cases, baseUrl, variables, businessOnly=false) {
  const origin = validateBaseUrl(baseUrl);
  const vars = new Map(Object.entries(variables));
  for (const [index,item] of cases.entries()) {
    try {
      requireSafe(item.method === 'GET', '规格只支持 GET。');
      prepare(item, origin, vars, false, businessOnly);
    } catch {
      throw new Blocked('整批未发送：所选第 ' + (index+1) + ' 条的参数、请求头或编码后地址无效。');
    }
  }
}

export async function runCases({ cases, baseUrl, variables = {}, allowWrite = false, timeoutMs = 5000, signal, specBatch = false, exactStates = false, businessOnly = false }, onEvent = () => {}) {
  requireSafe(Array.isArray(cases) && cases.length <= MAX_CASES, '每次最多运行 50 条用例。');
  const vars = new Map();
  let origin, invalid;
  try {
    origin = validateBaseUrl(baseUrl);
    requireSafe(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 30000, '超时时间应为 1 到 30000 毫秒。');
    requireSafe(!businessOnly || (specBatch===true && exactStates===true && !allowWrite),
      '仅限只读状态向导记录实际 HTTP。');
    const limit = specBatch === true && cases.every(c=>c?.method==='GET') ? MAX_CASES * 21 : 100;
    requireSafe(isObject(variables) && Object.keys(variables).length <= limit, '请提供不超过 ' + limit + ' 项的变量对象。');
    for (const [key, value] of Object.entries(variables)) {
      if (typeof value === 'number') requireSafe(safeNumber(value), '运行变量：' + numberError);
      requireSafe(isVariable(key) && isScalar(value) && String(value).length <= 8192, '存在无效的变量名或变量值。');
      if (value !== '') vars.set(key, value);
    }
    if (allowWrite === true) preflightWrites(cases, origin, vars);
  } catch (err) { invalid = problem(err); }
  const results = [];
  const summary = { total: cases.length, passed: 0, failed: 0, blocked: 0, error: 0 };
  let next = 0;
  for (const raw of cases) {
    const item = isObject(raw) ? raw : {};
    const redact = redactor([...vars.values(), ...(isObject(variables) ? Object.values(variables) : [])]);
    const path = typeof item.path === 'string' && /^\/(?!\/)/.test(item.path)
      ? item.path.split(/[?#]/)[0] + (item.path.includes('?') ? '?…' : '') : '〈无效路径〉';
    const meta = {
      id: redact(item.id ?? String(results.length + 1)), name: redact(item.name ?? '未命名用例'),
      method: /^(?:GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(item.method) ? item.method : '—', path: redact(path)
    };
    let outcome = invalid, start = performance.now();
    if (!invalid) {
      try {
        const plan = prepare(item, origin, vars, allowWrite, businessOnly);
        if (next > performance.now()) await delay(next - performance.now(), undefined, { signal });
        requireSafe(!signal?.aborted, '已停止。');
        start = performance.now();
        next = start + 150;
        outcome = evaluate(plan, await send(plan, timeoutMs, signal, businessOnly), vars, exactStates);
      } catch (err) { outcome = problem(err); }
    }
    // Do not fall back to a previous token after a failed login/extraction.
    if (outcome.status !== 'passed' && isObject(item.extract)) {
      for (const key of Object.keys(item.extract)) vars.delete(key);
    }
    const result = { ...meta, ...outcome, durationMs: Math.round(performance.now() - start) };
    results.push(result);
    summary[result.status]++;
    await onEvent(result);
  }
  return { results, summary };
}
