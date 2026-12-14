# 账户服务 · 冒烟测试

在配套的本地演示服务上依次执行。下面的账号只用于演示，不要把真实密码写进文档。

## 服务健康检查

- 请求方式：GET
- 接口地址：`/health`
- 预期状态码：200
- JSON 断言：`{"ok": true}`

## 登录并保存令牌

**请求：** POST /login

### 请求体

```json
{
  "username": "demo",
  "password": "demo"
}
```

- 预期状态码：200
- JSON 断言：`{"ok":true}`
- 提取变量：`{"token":"data.token"}`

## 读取我的资料

- 请求：GET /profile
- 请求头：`{"Authorization":"Bearer {{token}}"}`
- 预期状态码：200
- JSON 断言：`{"data.username":"demo"}`
