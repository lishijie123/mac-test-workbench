// Deterministic loopback API for the demo. No disk writes or external services.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';

const documents=[{name:'catalog.md',markdown:`# 目录条目状态
| 地址 | 本机合成 |
|---|---|
| 接口地址 | /catalog/check |
| 请求方式 | HTTP/GET |
| 是否登录 | 是 |
| 入参示例 | url?item=demo |
| 响应参数 | 参数名称 | 参数类型 | 参数说明 |
| status | String | 401=未登录 |
| data | object | 条目 |
| --visibility | integer | 可见性：0=隐藏，1=展示 |
| --starred | int | 收藏状态：0=未收藏，1=已收藏 |
| --title | String | 标题 |
| --stock | int | 库存 |
| --price | number | 价格 |
| --city | String | 城市 |
| --name | String | 名称 |
| 响应示例 | {"status":"1","data":{"visibility":1,"starred":0,"stock":2,"title":"示例","price":10,"city":"合成","name":"测试"}} |`}];
const people=[
  {id:'A',alias:'A',anonymous:false,tags:['data.visibility=0','data.starred=0']},
  {id:'B',alias:'B',anonymous:false,tags:['data.visibility=1','data.starred=0']},
  {id:'C',alias:'C',anonymous:false,tags:['data.visibility=1','data.starred=1']}
];
const anonymous={id:'anonymous',alias:'匿名',anonymous:true,tags:[]};

// 合成响应与文档、预先声明的标签分别定义。每次启动独立生成凭据；异常只影响该次请求。
function catalogFixture() {
  const tokens=new Map(), replies=new Map();
  for (const [key,body] of Object.entries({
    A:{status:'1',data:{visibility:0,starred:0}},
    B:{status:'1',data:{visibility:1,starred:0}},
    C:{status:'1',data:{visibility:1,starred:1}},
    wrong:{status:'1',data:{visibility:1,starred:0}},
    expired:{status:'401'}
  })) {
    const token=randomBytes(24).toString('hex');
    tokens.set(key,token);
    replies.set('Bearer '+token,body);
  }
  return {
    config:{documents,identities:people,auth:'bearer',status:200,query:['demo']},
    // 仅在服务端完整匹配内置练习时注入合成凭据；仍须通过正式解析、授权与执行预检。
    prepare({guidedPreset, ...data},baseUrl) {
      if (!['normal','wrong','expired'].includes(guidedPreset) || data.baseUrl!==baseUrl ||
          Object.hasOwn(data,'projectId') || !same(data.documents,documents) ||
          !Array.isArray(data.scenarios) || data.scenarios.some(s=>s?.status!==200 || !same(s.query,['demo'])) ||
          !Array.isArray(data.identities) || data.identities.length>4 ||
          !data.identities.every(i=>[anonymous,...people].some(p=>same(i,p))) ||
          (data.identities.some(i=>!i.anonymous) && data.auth!=='bearer')) return;
      data.identities=data.identities.map(i=>i.anonymous ? i : {
        ...i,credential:tokens.get(i.id==='C' && guidedPreset!=='normal' ? guidedPreset : i.id)
      });
      return data;
    },
    serve(req,send) {
      if (req.url!=='/catalog/check?item=demo' || req.headers.cookie!==undefined) return send(400,{ok:false});
      if (req.headers.authorization===undefined) return send(200,{status:'401'});
      const reply=replies.get(req.headers.authorization);
      return reply ? send(200,reply) : send(401,{status:'401'});
    }
  };
}

export async function startFixture({ testRoutes = false } = {}) {
  const catalog = catalogFixture();
  const token = randomBytes(20).toString('hex');
  const server = createServer(async (req, res) => {
    function send(status, data, extra = {}) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
      res.end(JSON.stringify(data));
    }
    const route = req.method + ' ' + req.url.split('?')[0];
    try {
      if (route === 'GET /catalog/check') return catalog.serve(req,send);
      if (route === 'GET /health') return send(200, { ok: true });
      if (route === 'POST /login') {
        let raw = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) return send(413, { ok: false });
        }
        const body = JSON.parse(raw);
        if (body?.username === 'demo' && body?.password === 'demo') return send(200, { ok: true, data: { token } });
        return send(401, { ok: false });
      }
      if (route === 'GET /profile') {
        if (req.headers.authorization !== 'Bearer ' + token) return send(401, { ok: false });
        return send(200, { data: { username: 'demo' } });
      }
      if (testRoutes) {
        if (route === 'GET /redirect') return send(302, {}, { Location: '/health' });
        if (route === 'GET /slow') {
          res.writeHead(200);
          res.write('{');
          const timer = setTimeout(() => res.end('}'), 1500);
          res.on('close', () => clearTimeout(timer));
          return;
        }
        if (route === 'GET /large') return send(200, { data: 'x'.repeat(1100000) });
        if (route === 'GET /text') return res.end('ready secret-text');
        if (route === 'GET /echo') return send(200, {
          nested: [{ ok: true }], url: req.url, secretEcho: req.headers['x-value'],
          access_token: 'never-print-token', password: 'never-print-password', sessionId: 'never-print-session'
        });
      }
      send(404, { ok: false });
    } catch {
      if (!res.headersSent) send(400, { ok: false });
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    catalog,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })
  };
}
