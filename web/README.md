# CordiSwarm 工作台

`web/` 是 CordiSwarm 的 Vue 3 单页工作台，使用 Vite、TypeScript、Pinia、Tailwind CSS 与 Vue Flow。工作台包含存档总览、角色任务、执行事件、知识索引、运行时、会话画布和集群协同，运行数据通过 `POST /rpc` 接入 runtime 控制面。

## 开发

```powershell
npm install
npm run dev
```

开发服务器会把 `/rpc` 请求代理到 `http://127.0.0.1:8123`，可通过 `RUNTIME_URL` 覆盖目标地址。

## 构建与测试

```powershell
npm run build
npm test                 # 14 个文件、47 个用例
```

生产构建输出到 `web/dist/`，由 `runtime` 同源托管。运行时不可达时，工作台显示不可达状态；存档为空时保持空状态，不填充示例数据。
