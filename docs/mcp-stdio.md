# MCP stdio 接入

通过同一个安装包运行 `huaqing mcp serve --stdio`，宿主通过 stdin/stdout 交换 MCP 消息。工具从 operation 目录投影，调用同一 `execute()`；OA 认证、人员规则、参数和结果校验仍由原实现负责。无需 A 会话或特定 Harness 的身份文件。

常用 OA 工具的 `title` 和 `description` 首句标明办理任务。只保留函数名称、描述和参数的宿主也能展示中文任务说明。名称和输入契约以本连接的 `tools/list` 为准。宿主已有目标工具时可直接调用，延迟加载时用宿主的完整工具名定向发现一次。配置、权限或连接发生变化时，重新核对当前可用工具。离线任务表随共享 Skill 一起导出。[常用任务入口](../skills/huaqing-shared/references/oa-task-routes.md)

## 启动

```sh
node /absolute/安装目录/dist/cli.js mcp serve --stdio \
  --config /absolute/配置/config.json --profile oa-profile \
  --tools system.info,auth.status,oa.workflow.todo,oa.workflow.detail \
  --timeout 30000
```

`--tools`使用逗号分隔的 **operation ID**；省略时选择当前已启用且显式开放的operation。默认启用登记的只读集合，按OA/A/QCC连接过滤；写入流程及其配套票据/恢复工具须启动时加`--allow-write`，读本机材料的工具还须明确`--file-root`。未知、重复、空白或缺少相应授权的ID在启动时拒绝。它控制本进程工具范围，不能授予上游权限。

为 OA 工具配置允许集合时，将 `auth.status` 纳入同一配置。用户报告已登录，或业务返回 `AUTH_SESSION_UNCERTAIN` 时，用 `huaqing_auth_status` 的 `{"input":{}}` 一次核对固定 profile。若仍未决，部署维护者用该 MCP 进程相同的配置、profile、凭据后端和状态目录执行已授权的 OA 登录。

`--timeout` 为每次工具调用的总预算上限，范围 1–300000 毫秒，默认 30000。MCP 的 stdin/stdout 由协议占用，不接受 `--input`、`--json`、`--output` 或 `--format`；启动错误只写安全的 stderr 诊断。`mcp serve --help` 可离线使用。

宿主需要传入的进程配置示意：

```json
{
  "command": "/absolute/path/to/node",
  "args": [
    "/absolute/安装目录/dist/cli.js", "mcp", "serve", "--stdio",
    "--config", "/absolute/配置/config.json", "--profile", "oa-profile",
    "--tools", "system.info,auth.status,oa.workflow.todo,oa.workflow.detail"
  ],
  "env": {
    "HUAQING_STATE_HOME": "/absolute/私有状态目录",
    "HUAQING_CREDENTIAL_STORE": "encrypted-file",
    "HUAQING_CREDENTIAL_MASTER_KEY_FILE": "/absolute/独立密钥目录/master-key"
  }
}
```

按宿主要求把上述进程设置放进其 MCP 配置中。密钥文件和状态目录使用运行用户的私有权限；配置中的 appKeyRef/appSecretRef 引用也必须能在该进程环境中解析。示例只说明进程字段，具体产品/版本接入仍按 M4.4 实测。

首次 OA 登录通过原 CLI 的 `auth login` 完成，使用相同 config/profile、状态目录及凭据后端。MCP 不暴露登录、退出或修改默认 profile；既有读取仍可能刷新应用会话、保存人员核验证据并产生退出码 11 的未决状态，不能把“远端业务只读”理解为本地状态完全不变。

启用已经交付的写入和恢复工具，例如修订既有草稿：

```sh
huaqing mcp serve --stdio --allow-write \
  --config /absolute/config.json --profile oa-profile \
  --tools oa.expense.amend,operations.prepare,operations.apply,operations.status,operations.reconcile
```

`operations.prepare`、`operations.apply`、`operations.status`、`operations.reconcile` 共用当前进程允许的 OA 写操作集合。用 `--tools` 显式选择时，同时列入底层业务 operation ID。发现的 schema 按该集合生成。按 `executionId` 应用或回查时，再核对本地台账记录的实际业务 operation。被移出允许集合的记录返回 `EXECUTION_NOT_FOUND`，运维仍可使用相同已授权 profile 的 CLI 查询历史记录。没有获准的业务写操作时，四个执行工具均不可用。

需处理 PDF、Word 或图片原件时，另外重复提供 `--file-root /absolute/private-materials`。将授权根限定为材料目录。事由修订等无需读取本机文件的工具可在无材料根时使用。依赖材料根的业务操作须先获准，执行工具收到文件路径时，仍由实际读取处核对路径、文件及授权根。

通过 MCP 下载 OA 附件时，用 `--download-root /absolute/private-downloads` 授权一个现有下载目录。使用 `--tools` 的宿主还要加入 `oa.file.download`。调用传附件 `fileId` 和下载目录内的新绝对 `targetPath`，使用当前 profile 访问 OA，成功后返回路径、字节数及 SHA-256。`--download-root` 单独管理落盘权限，OA 文件下载无需 `--allow-write`。

## 工具与发现

| operation ID | MCP 工具名 | 可用条件 |
| --- | --- | --- |
| `system.info` | `huaqing_system_info` | 无账号、无配置可用 |
| `auth.status` | `huaqing_auth_status` | 固定 profile 配置了 OA 连接 |
| `oa.person.resolve` | `huaqing_oa_person_resolve` | 同上；读取时仍校验认证 |
| `oa.identity.show` | `huaqing_oa_identity_show` | 固定 profile 配置了 OA 连接 |
| `oa.workflow.todo` | `huaqing_oa_workflow_todo` | 同上；读取时重新核验操作者 |
| `oa.workflow.detail` | `huaqing_oa_workflow_detail` | 同上；读取时重新核验操作者 |
| `oa.workflow.approval.data.list` | `huaqing_oa_workflow_approval_data_list` | 按表单列出当前操作者可见的审批数据 ID。按返回的下一页继续查询。 |
| `oa.workflow.approval.data.get` | `huaqing_oa_workflow_approval_data_get` | 配置 OA 连接，按审批数据 ID 读取详情和 OA 返回的附件链接 |
| `oa.workflow.approval.data.batch.get` | `huaqing_oa_workflow_approval_data_batch_get` | 配置 OA 连接，最多 10 个审批数据 ID |
| `oa.file.preview` | `huaqing_oa_file_preview` | 配置 OA 连接，提交明确文件 ID 及目标已启用的预览插件类型 |
| `oa.file.download` | `huaqing_oa_file_download` | 配置 OA 连接并授权 `--download-root`，使用允许集合时列入该 operation |
| `oa.workflow.fields` | `huaqing_oa_workflow_fields` | 同上；读取明确 form ID 的字段元数据，不授予写入能力 |
| `oa.workflow.search` | `huaqing_oa_workflow_search` | 配置 OA 连接，传 `resolveForm:true` 可在唯一命中时同时返回表单和字段 |
| `oa.workflow.draft.create` | `huaqing_oa_workflow_draft_create` | 固定 OA profile，启动时开放草稿写入，按操作者的可发起流程与表单元数据办理，调用时传确认和稳定任务键 |
| `oa.workflow.travel.application.draft` | `huaqing_oa_workflow_travel_application_draft` | 启动时开放写入。使用 `--tools` 的宿主需列入该 ID。调用时需要目标 OA 连接的 `travelApplication` 绑定、确认和稳定任务键 |
| `agentos.me`、`knowledge.context/search/document.get` | 同一ID转换规则 | 配置独立agentos连接；首次登录须同profile CLI，调用仍受A资源ACL限制 |
| `qcc.tools.list`、`qcc.company.search/detail` | 同一ID转换规则 | 配置qcc连接；企业工具还须显式批准真实schema，可能计费 |

华清服务端发现不解析秘密、不登录、不请求远端；`qcc.tools.list`本身是显式查询供应商目录的业务工具。仅配置了连接不证明权限。调用再次核对允许集合和配置能力，不能通过猜名执行隐藏写工具、auth.login或profile.use。`auth.status`保留OA连接条件；只有A的profile可用同上下文CLI `auth status --provider agentos`查询本地会话。

显式`--allow-write`后，目录中标注的业务写入及prepare/apply/status/reconcile工具才能发现和调用。已开放的材料核对只需`--file-root`，无需业务写许可。直接上传/发票保存工具没有材料根时不公开。写入注解按真实effects投影，status/票据查询等配套读取仍为readOnly；注解是提示，不能代替共同执行器的确认、身份或幂等检查。

实际 profile 名和进程环境变量快照在启动时固定；其他进程修改默认 profile 不会让运行中的 MCP 切换账号。每次 list/call 重新读取配置；一次 call 的能力检查和业务执行使用同一份配置快照。连接被移除或配置无效时明确失败，不回退到其他 profile。修改启动参数、进程环境或工具允许集合后须重启进程；同一 profile 的连接配置变更在下一次调用读取。

## 参数与结果

每个工具的 arguments 使用两层结构：

```json
{
  "input": {"page": 1, "pageSize": 20},
  "execution": {"timeoutMs": 10000}
}
```

`input` 必填，复用对应 operation 的 schema。`huaqing schema ID` 展示完整 CLI 契约，MCP `tools/list` 展示按当前允许集合投影的执行工具契约。无业务参数时传 `{"input":{}}`。所有工具的 `execution` 可指定 `timeoutMs`，它只能缩短启动预算。直接业务写入接受 `confirm`、`idempotencyKey` 和 `dryRun`。prepare 只额外接受 `idempotencyKey`，apply 只额外接受 `confirm`，status/reconcile 仅接受 `timeoutMs`。两层均拒绝未知字段，配置、profile、环境变量、操作者、文件授权根及 CLI flags 由进程启动方管理。

```json
{
  "input": {"targetRequestId":"123","updates":{"reason":{"expected":"原事由","value":"已核实新事由"}}},
  "execution": {"confirm":true,"idempotencyKey":"task-amend-001","timeoutMs":30000}
}
```

直接业务写工具在发现时说明两种调用方式。已获授权的实际写入同时传 `execution.confirm:true` 和本步骤的稳定 `execution.idempotencyKey`，预演传 `execution.dryRun:true`。缺确认返回退出码 10，缺稳定键返回 2，这两种错误都在 `error.hint` 提供完整的 MCP 调用要求。通过 prepare 取得 executionId 后，apply 使用原输入、该 ID 及 confirm=true。强杀或退出 11 后保持原键和输入，通过 status 与只读 reconcile 核实。

成功及业务失败都返回相同的 CLI envelope，放在 `structuredContent` 中，并以相同 JSON 写入一条 text content，兼容只能读取文本的宿主。`outputSchema` 同样包装 envelope，其 data 复用 operation 的输出 schema。MCP `_meta["huaqing/exitCode"]` 给出对应 CLI 退出码；它不是 MCP 服务器进程的退出码。

业务错误返回 `isError: true`，例如输入 2、认证 3、权限 4、超时 5、未决 11。未知/隐藏工具及不支持的方法属于协议错误。原始异常、凭据和上游正文不写进协议错误或 stderr；合法业务数据仍可能敏感，由宿主控制展示和保存。

`meta.requestId` 仍是 CLI 调用追踪 ID；JSON-RPC id、OA 申请单 ID 和后续 M3 executionId 分别使用，不可互换。错误处理与 auth.status/identity.show 的恢复原则见 [通用进程指南](harness-process.md)。

## 取消和连接生命周期

客户端取消通知经 SDK 传给同一个业务 AbortSignal，停止后续步骤。SDK 在请求取消或连接关闭后抑制该请求的回包，因此客户端不能期待额外的退出码 130 envelope；取消也不撤销已发送的请求。需要确认认证状态时，保持连接并另发 auth.status，或使用相同配置的 CLI 查询。

服务器自身的工具期限没有取消 JSON-RPC 请求，仍会返回正常的错误结果。认证轮换结果不明时保留 `status=uncertain`、退出码 11 和 `retryable=false`；不以普通超时覆盖。服务端 Adapter 不增加自动重试，现有安全业务读取保留原有有限重试规则。

业务已完成持久提交并返回确定成功时，外层迟到期限不把该结果重写成普通超时。写入派发后的丢响应/取消/超时仍由执行记录返回11和已知回执；普通写工具TIMEOUT也不标为可自动重试。客户端取消后SDK是否发送最终回包仍按协议处理，结果未收到不能解释为没有执行。

QCC企业查询虽为read，也标记metered：已收到的结果保留，外层TIMEOUT不标可重试；tools/call派发后未决退出11，不能按普通读取循环重试。原始供应商result保持businessStatus=unclassified；isError及quotaMayBeConsumed均须核对。知识库授权下载、Skills导出、状态运维与外部MCP通用包装通过标准进程入口调用。OA 文件元数据使用只读工具 `huaqing_oa_file_info`，附件下载使用带落盘授权的 `huaqing_oa_file_download`。

期限限制等待和后续步骤，不能抢占 JavaScript 同线程的同步校验；这部分工作由输入上限约束。与 CLI 一致，已确定的配置、权限或业务错误保留原类别，受控取消才按对应期限原因映射为超时，未决结果始终优先。不能仅凭调用耗时推断应收到哪一错误码。

宿主应在读完所需响应后关闭 stdin。EOF 或进程终止会取消在途工作并关闭连接；如果没有收到最终结果，按可能已经派发处理，通过现有状态入口核实，不能直接重放写操作。

连接采用有界传输：输入帧上限 8 MiB + 64 KiB（包含协议字段），最多 32 个在途请求/handler、待决请求总字节最多 64 MiB；单次事件循环批次最多 64 条消息。单响应最多 32 MiB、待发送总量最多 64 MiB，输出背压及退出收尾预算分别为 5 秒。无效 JSON/UTF-8、不完整 EOF、重复在途请求 ID 或超限会关闭连接并输出固定安全诊断，不伪造业务成功。宿主应控制并发和读取 stdout；断连后核实已有请求状态。

## 协议与范围

锁定官方 TypeScript SDK server/core 2.4.0，使用 `serveStdio` 处理现代 `2026-07-28` 和旧版 `2025-11-25` 的连接生命周期。现代客户端使用 `server/discover` 及每请求的协议元数据；旧版客户端使用 initialize/initialized。版本、resultType 和编码由 SDK 处理，不另外实现 JSON-RPC 路由。[官方 stdio 实现](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.4.0/packages/server/src/server/serveStdio.ts)

材料根由部署方在启动参数明确提供，最多16个现有目录；默认没有根即拒绝全部业务材料读取。根固定canonical位置和目录身份，实际快照读取处在打开前后核对根/祖先身份、文件引用和稳定字节；路径逃逸、最终符号链接、根替换和文件变动均拒绝，图文仍遵循原件类型/大小/摘要限制。POSIX拒绝组/其他用户可写的材料目录；Windows ACL由部署方设置。配置与凭据引用是独立的启动授权，不受业务输入扩权。

固定SDK在现代2026-07-28协议不支持旧式server→client listRoots请求，因此本实现统一使用静态部署根，兼容现代与旧宿主，不要求roots能力或额外握手。该策略是业务路径授权，不是对同UID恶意本机进程的OS沙箱；材料目录须由可信写入者保持稳定，不承诺敌对本机并发下原子beneath约束。

新增工具的真实宿主、跨平台及生产写入验收由统一里程碑记录；代码或本机替身通过不等于所有Harness已经验收。
