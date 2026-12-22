---
'@gopowerteam/request-generate': patch
---

修复 generate 静默使用过期 `.request/` 快照的问题:生成前自动刷新接口快照

**问题**:`generate` 的产物完全来自 `.request/<name>.json` 本地快照(`planGeneration` 会把 input 无条件改写为快照路径),但 generate 自身从不刷新快照——快照刷新完全依赖用户手动运行 `request-download`。网关接口升级后(如 springdoc 从 3.0 升到 3.1),忘记重新 download 会导致:快照未变时账本判定"无变化"直接跳过生成;快照过期时静默产出旧接口的模型。表现为"无法识别字段类型":新模型/新字段整体缺失(实测:旧快照 101 个模型,新文档 230 个,Customer/Employee 等业务模型全部丢失)。

**修复**:`Generate.startup` 在账本判定**之前**刷新每个应用的快照,复用 `Download.downloadOpenAPIFile`:

- URL 输入:条件请求(ETag / Last-Modified),内容未变化时 304 零写入,不破坏账本增量语义
- 本地文件输入:直读复制,不走网络
- **失败降级**:本地快照存在 → 告警(`logger` 开启时)后基于旧快照继续,离线/后端不可用不阻塞生成;快照缺失 → 中断并明确提示检查网络或先运行 `request-download`

`download(options)` 仍可显式预取(如离线前批量拉取、审查快照内容),语义不变。`request.config.ts` 与 vite-plugin 用法无需任何改动。
