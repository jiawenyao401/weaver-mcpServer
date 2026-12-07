# OA 写入准备与异常恢复

确认目标、全部已知事实和本次授权后，给业务 MCP 工具传原始 `input` 以及 `execution.confirm:true` 和稳定 `execution.idempotencyKey`。需要先预览时使用工具 schema 支持的 `dryRun`，或按下表分别准备和应用。记录本次授权连接、原输入、稳定键和 `executionId`。

| 工具 | arguments |
| --- | --- |
| `huaqing_operations_prepare` | 在 `input` 中传原 operation ID 和业务输入，在 `execution.idempotencyKey` 中传稳定键 |
| `huaqing_operations_apply` | 在 `input` 中传原 `executionId` 和原业务输入，在 `execution.confirm` 中传 `true` |
| `huaqing_operations_status` | `{"input":{"executionId":"EXECUTION_ID"}}`，未获执行 ID 时可传原 `operation` 和 `idempotencyKey` |
| `huaqing_operations_reconcile` | 在 `input` 中传原 `executionId` 与 schema 允许的原业务输入，只读核对原办理结果 |

用 `error.code` 和 `hint` 区分输入、认证、权限和确认条件。OA 结果为 `uncertain`、退出码 11，或在派发后断连、取消而没有可信回执时，先查原执行并保留原记录，避免换键重放。草稿版本、预期原值或明细行变化时，只读定位同一草稿并核对实际字段。收款来源不完整时保留已建草稿与票据，通过获准私密渠道核对资料。

`OA_AUTH_FAILED`、`OA_LOGIN_REQUIRED`、`AUTH_SESSION_UNCERTAIN` 和 `AUTH_COMMIT_UNCERTAIN` 由获准维护者使用同一连接的 `oa-cli auth status` 查会话，必要时按授权重新建立。已启动的写入仍沿原执行回查。`IDENTITY_COMMIT_UNCERTAIN` 先用 `huaqing_oa_identity_show` 核对。

`meta.requestId` 用于追踪工具调用，OA `data.requestId` 定位申请单。历史已导入执行按原执行 ID 或稳定键查已登记回执。材料无法与原路径及摘要核对时，通过同一单据的已授权读工具人工核查。
