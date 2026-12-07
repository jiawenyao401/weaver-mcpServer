# 旧 OA 调用迁入远程 MCP

宿主通过独立 OA 服务的 `/mcp` 发现并调用授权范围内的工具。以 `tools/list` 返回的工具名和 schema 为准，宿主生成的服务名前缀沿用其管理配置。

| 旧调用 | 远程工具或入口 |
| --- | --- |
| 应用登录、查询状态、续期、退出 | 维护者经 `oa-cli auth login/status/refresh/logout` 调用 `oa_auth_login/status/refresh/logout` |
| `oa identity verify` | `huaqing_oa_identity_verify`，要求显式允许写入本地核验证据 |
| `doctor --live` | 用 `huaqing_oa_workflow_todo` 传 `{"input":{"page":1,"pageSize":1}}` 验证同一上游待办请求。该读操作先核验固定操作者。需要查看核验证据时调用 `huaqing_oa_identity_show` |
| `operations status` | 按原执行 ID 或原操作和幂等键调用 `huaqing_operations_status`。维护者按配置的历史恢复范围查询 |
| 读取宿主原件绝对路径 | 宿主先上传文件到授权的材料入口，后续工具使用返回的材料 ID |
| 附件落盘目标路径 | `huaqing_oa_file_download` 返回限时下载材料。宿主通过受控下载端点取回原件并核对 SHA-256 |

旧 `api raw` 支持的六种 OA 读取分别对应已登记的工具。部署只开放已授权的工具。

| 旧方法和路径 | 远程工具 |
| --- | --- |
| `POST /api/hrm/restful/queryEmployee` | `huaqing_oa_person_resolve` |
| `POST /api/workflow/list/paService/v1/getToDoWorkflowRequestList` | `huaqing_oa_workflow_todo` |
| `GET /api/fna/workflow/core/paService/v1/getWorkflowRequest` | `huaqing_oa_workflow_detail` |
| `GET /workflow/v2/getFieldById` | `huaqing_oa_workflow_fields` |
| `POST /api/inc/biz/v1/sync` | `huaqing_oa_invoice_query` |
| `POST /api/inc/biz/v1/get` | `huaqing_oa_invoice_inspect` |

历史状态迁移见 [本地状态备份与迁移](../state-maintenance.md)。
