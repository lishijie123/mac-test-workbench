// 只处理独立的纵向 GET 规格表。标准用例另走 parseMarkdown，不混用或降级解析。
import { parseSpecSection } from './parser.mjs';

const MAX = 50;
const MAX_BYTES = 512 * 1024;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validName = name => typeof name === 'string' && !!name.trim() && name.length <= 255 &&
  !/[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) && !/^\.{1,2}$/.test(name);
const address = /^\|?\s*地址\s*\|/;
const heading = /^#{1,6}\s+\S/;
const divider = /^(?:-{3,}|\*{3,}|_{3,})$/;

// 仅在下一张“地址”表前移动一个相邻标题和可选的独立水平线。
// 不过滤前言、附加规则、尾部文本或代码围栏，全部交给严格单表解析器。
function splitDocument(markdown, source, sourceIndex, sections, issue) {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  const location = {source, sourceIndex};
  const previous = index => {
    while (index >= 0 && !lines[index].trim()) index--;
    return index;
  };
  let start;
  const append = end => sections.push({ ...location, offset:start, lines:lines.slice(start, end) });
  for (let index = 0; index < lines.length; index++) {
    if (!address.test(lines[index].trim())) continue;
    const count = sections.length + (start === undefined ? 0 : 1);
    if (count >= MAX) {
      issue(location, index + 1, '一次最多导入 50 个接口，请拆分后重试。');
      return;
    }
    const before = previous(index-1);
    const nextStart = before >= 0 && heading.test(lines[before].trim()) ? before : index;
    if (start === undefined) {
      const orphan = lines.slice(0, nextStart).findIndex(line => line.trim());
      if (orphan >= 0) {
        issue(location, orphan+1, '首张规格表前有额外内容或多个标题，不能自动划分接口。');
        return;
      }
    } else {
      const separator = previous(nextStart-1);
      append(separator >= 0 && divider.test(lines[separator].trim()) ? separator : nextStart);
    }
    start = nextStart;
  }
  if (start === undefined) issue(location, 1, '未识别到独立的地址规格表，请将标准用例与规格表分开导入。');
  else append(lines.length);
}

/**
 * documents: [{name, markdown}]。省略 batchOptions 只生成草稿，绝不自动选中检查项。
 * batchOptions: 按原文顺序提供已确认的 [{id,status,checks,auth?,header?}]。
 * 所有 line 均从 1 开始、相对于其原始文件；sourceIndex 从 0 开始。
 * 一处结构或选项有误即整批无可执行用例，未选规格仍保留在 specs 中。
 */
export function parseSpecBatch(documents, batchOptions, inspect) {
  const specs = [], cases = [], issues = [], notices = [];
  const plan = {format:'spec-batch', specs, cases, issues, notices};
  const issue = ({source='',sourceIndex=0,id}, line, message) =>
    issues.push({source, sourceIndex, ...(id ? {id} : {}), line, message});
  if (!Array.isArray(documents) || !documents.length || documents.length > MAX) {
    issue({}, 1, '请选择 1 至 50 份 Markdown 规格文档。');
    return plan;
  }
  const sections = [];
  let bytes = 0;
  for (const [sourceIndex, document] of documents.entries()) {
    if (!record(document) || !validName(document.name) || typeof document.markdown !== 'string' ||
        Object.keys(document).some(key => !['name','markdown'].includes(key))) {
      issue({sourceIndex}, 1, '文档需要文件名与 Markdown 正文，不能包含目录、控制字符或附加字段。');
      return plan;
    }
    const {name, markdown} = document;
    bytes += new TextEncoder().encode(markdown).length;
    if (bytes > MAX_BYTES) {
      issue({source:name, sourceIndex}, 1, '本批文档合计超过 512 KiB，请拆分后重试。');
      return plan;
    }
    splitDocument(markdown, name, sourceIndex, sections, issue);
  }
  if (issues.length) return plan;

  const selected = new Map();
  if (batchOptions !== undefined) {
    if (!Array.isArray(batchOptions) || !batchOptions.length || batchOptions.length > sections.length) {
      issue({}, 1, '请按原文顺序提交明确确认的接口及检查项。');
      return plan;
    }
    let last = 0;
    for (const option of batchOptions) {
      const number = record(option) && typeof option.id === 'string' &&
        /^spec-[1-9]\d?$/.test(option.id) ? Number(option.id.slice(5)) : 0;
      if (number <= last || number > sections.length) {
        issue({}, 1, '接口编号无效、重复或顺序错误，请重新核对。');
        return plan;
      }
      const {id, ...rules} = option;
      selected.set(id, rules);
      last = number;
    }
  }

  for (const [index, section] of sections.entries()) {
    const {source, sourceIndex, offset, lines} = section;
    const number = index + 1, id = 'spec-' + number;
    const location = {id, source, sourceIndex};
    const options = selected.get(id);
    const parsed = parseSpecSection(lines, options, {offset, number, inspect});
    if (!parsed) {
      issue(location, offset+1, '规格表不完整，缺少接口地址或包含其他格式。');
      continue;
    }
    for (const problem of parsed.issues) issue(location, problem.line, problem.message);
    for (const notice of parsed.notices) notices.push({...location, ...notice});
    const spec = parsed.spec;
    if (!spec) continue;
    const {line, fields, query, login} = spec;
    const suggestions = fields.filter(f => f.path).map(f => ({line:f.line, path:f.path, kind:'type'}));
    specs.push({
      ...location, name:spec.method+' '+spec.path, ...spec, suggestions,
      queryKeys:query.map((_, i) => 'spec'+number+'Query'+i),
      credentialKey:login ? 'spec'+number+'Credential' : null
    });
    const note = message => notices.push({...location, line, message});
    if (suggestions.length < fields.length) note('部分字段缺少唯一路径，未生成建议，请人工核对；未选择的字段不参与测试。');
    if (!options) note('待补充：预期 HTTP 状态、字段检查'+(login?'、登录方式':'')+'。未确认，不执行。');
    note('请核对参数必填性，选择授权测试环境并填写查询值'+(login?'及短期凭据':'')+'。结构检查不验证业务值。');
    if (parsed.cases.length === 1) cases.push({...parsed.cases[0], id});
  }
  if (issues.length) cases.length = 0;
  return plan;
}
