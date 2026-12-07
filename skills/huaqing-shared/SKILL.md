---
name: huaqing-shared
description: OA MCP 的工具发现、身份核对、调用及未决结果恢复规则。开始 OA 办理前使用。
---

# OA MCP 共用指导

## 发现与调用

通过宿主已连接的 OA MCP 服务查找当前任务的工具。知道目标时按宿主显示的完整名称定向查找一次，其他任务按 [`references/oa-task-routes.md`](references/oa-task-routes.md) 选路。只调用当前连接已开放的工具。工具、连接或权限变更后重新核对当前目录。

按 `tools/list` 的 schema 把业务字段放入 `arguments.input`，执行选项放入 `arguments.execution`。有预算要求时指定 `execution.timeoutMs`。OA profile、环境与操作者由部署固定，按 [`references/oa-identity-and-permissions.md`](references/oa-identity-and-permissions.md) 核对。发现缺少工具或授权时报告具体缺项并停在该步骤。

## 核对结果

读 `structuredContent` 的 envelope，或解析文字结果中的同一 JSON。核对 `ok`、`operation`、`meta.status`、`isError`、`error`、`warnings` 与工具的 `_meta["huaqing/exitCode"]`。仅用可信成功回执确认办理完成。输入错误按 `error.details.issues` 和当前 schema 修正；OA 数值业务码和错误阶段应连同原执行记录保留。

OA 写入、鉴权结果未决或断连时，遵循 [`references/execution-recovery.md`](references/execution-recovery.md)。材料交接按宿主授权上传取得材料 ID，解析事实时可在宿主上核对原件，业务工具使用材料 ID。应用密钥交由获准维护者输入 `oa-cli` 的受保护通道。
