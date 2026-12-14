// 仅保存用户明确登记的 API 项目元数据。每次使用都重新读取，删除或换址后旧 ID 不再有效。
import { randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isIPv4 } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { parseSafeJson } from './parser.mjs';
import { allowedHeaderName } from './runner.mjs';

export class InputError extends Error {}
export function requireInput(ok, reason) { if (!ok) throw new InputError(reason); }

const invalidStore = '本机项目配置不可用。请检查配置目录、文件权限和内容，仍可使用本机演示。';
const uniqueId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const only = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(k => keys.includes(k));
const loopback = new Set(['127.0.0.1','localhost','[::1]']);

function validateProject(p) {
  requireInput(only(p,['id','name','baseUrl','auth','header','allowPrivateHttp']) && typeof p.id === 'string' && uniqueId.test(p.id),
    '项目标识有误。');
  requireInput(typeof p.name === 'string' && p.name === p.name.trim() &&
    /^[\p{L}\p{N} ._()（）·-]{1,40}$/u.test(p.name) && /[\p{L}\p{N}]/u.test(p.name),
    '请填写 1–40 字的项目别名，不要填入账号或凭据。');
  const message = '请输入准确的 https://主机[:端口]，不要附带路径、账号或查询参数。HTTP 仅支持本机回环或明确授权的内网 IPv4 地址。';
  let url;
  try { url = new URL(p.baseUrl); } catch { throw new InputError(message); }
  // 只识别 RFC 1918 IPv4 字面量，不解析主机名，也不向目标发送探测请求。
  const privateHttp = url.protocol === 'http:' && isIPv4(url.hostname) &&
    /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(url.hostname);
  // 不对授权内容做隐式改写：拒绝缩略 IP、编码主机、凭据、路径、片段和非标准形式。
  requireInput(p.baseUrl === url.origin && p.baseUrl.length <= 300 &&
    (url.protocol === 'https:' || privateHttp || (url.protocol === 'http:' && loopback.has(url.hostname))) &&
    url.port !== '0' && !url.hostname.endsWith('.') &&
    !/^(?:0\.|169\.254\.|127\.(?!0\.0\.1$)|\[::\]|\[::ffff:|\[fe[89ab])/i.test(url.hostname), message);
  requireInput(privateHttp ? p.allowPrivateHttp===true : !Object.hasOwn(p,'allowPrivateHttp'),
    '请单独确认已授权的内网测试地址，并知晓 HTTP 会明文传输登录凭据与参数。');
  requireInput(['none','bearer','header'].includes(p.auth) && (p.auth === 'header'
    ? typeof p.header === 'string' && /^[\w-]{1,80}$/.test(p.header) && allowedHeaderName(p.header)
    : !Object.hasOwn(p,'header')), '请选择登录方式，自定义方式只填写允许的请求头名称。');
}

export function checkDestination(baseUrl, consoleOrigin, demo) {
  const url = new URL(baseUrl);
  requireInput(!loopback.has(url.hostname) || [consoleOrigin,demo].every(o=>new URL(o).port!==url.port),
    '不能将控制台或临时演示地址登记为项目。');
}

// 文件很小，读写在一次同步事务中完成。保存采用同目录私有临时文件 + 原子重命名。
export function projectStore(dir = join(homedir(), '.mac-test-workbench')) {
  const file = join(dir,'projects.json');
  const safe = s => s.uid === process.getuid() && (s.mode & 0o077) === 0;
  function ensure(create) {
    requireInput(isAbsolute(dir),invalidStore);
    if (create) {
      try { mkdirSync(dir,{mode:0o700}); } catch (e) { if (e.code!=='EEXIST') throw e; }
    }
    const stat=lstatSync(dir,{throwIfNoEntry:false});
    if (!stat && !create) return false;
    requireInput(stat?.isDirectory() && safe(stat),invalidStore);
    return true;
  }
  function read() {
    if (!ensure(false)) return [];
    const stat=lstatSync(file,{throwIfNoEntry:false});
    if (!stat) return [];
    requireInput(stat.isFile() && stat.nlink===1 && safe(stat),invalidStore);
    const fd=openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s=fstatSync(fd);
      requireInput(s.isFile() && s.nlink===1 && safe(s) && s.size<=65536,invalidStore);
      const list=parseSafeJson(readFileSync(fd,'utf8'));
      requireInput(Array.isArray(list) && list.length<=50,invalidStore);
      for (const p of list) validateProject(p);
      for (const k of ['name','id']) requireInput(new Set(list.map(p=>p[k])).size===list.length,invalidStore);
      return list;
    } finally { closeSync(fd); }
  }
  function list() {
    try { return read(); } catch { throw new InputError(invalidStore); }
  }
  function update(change) {
    const temp=join(dir,'.'+randomUUID()+'.tmp'), lock=join(dir,'.saving');
    let locked=false, created=false;
    try {
      ensure(true);
      const fd=openSync(lock,'wx',0o600);
      locked=true;
      closeSync(fd);
      const projects=change(list());
      const tmp=openSync(temp,'wx',0o600);
      created=true;
      try { writeFileSync(tmp,JSON.stringify(projects)+'\n'); } finally { closeSync(tmp); }
      renameSync(temp,file);
      created=false;
      return projects;
    } catch (e) {
      if (e instanceof InputError) throw e;
      throw new InputError('无法保存本机项目。请确认目录可写且没有其他工作台正在保存。');
    } finally {
      if (created) unlinkSync(temp);
      if (locked) unlinkSync(lock);
    }
  }
  return {
    list,
    add(data, origin, demo) {
      requireInput(only(data,['name','baseUrl','auth','header','authorized','confirmedOrigin','allowPrivateHttp']) &&
        (data.allowPrivateHttp===undefined || typeof data.allowPrivateHttp==='boolean') &&
        data.authorized===true && data.confirmedOrigin===data.baseUrl,
        '请明确核对并授权该测试环境的协议、主机和端口。不要提交凭据。');
      const {name,baseUrl,auth}=data;
      const project={id:randomUUID(),name,baseUrl,auth,...(Object.hasOwn(data,'header') && {header:data.header})};
      if (data.allowPrivateHttp===true) project.allowPrivateHttp=true;
      validateProject(project);
      checkDestination(baseUrl, origin, demo);
      return update(projects=>{
        requireInput(projects.length<50 && !projects.some(p=>p.name===name),'项目名称已使用或项目已达 50 个。');
        return [...projects,project];
      });
    },
    remove(data) {
      requireInput(only(data,['id']) && typeof data.id==='string','请选择要删除的项目。');
      return update(projects=>{
        requireInput(projects.some(p=>p.id===data.id),'项目已不存在，请刷新页面。');
        return projects.filter(p=>p.id!==data.id);
      });
    }
  };
}
