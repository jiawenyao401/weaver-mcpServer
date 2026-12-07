# OA 源码契约与脱敏样例

本基线取自 xasp 提交 `e5ece871ea88789e4dc5779931810244beb117bb`。以该提交的 Git blob 为摘要对象，每份 fixture 的 `sources` 保存仓库相对路径和 SHA-256。`kind: source-derived` 与 `liveCapture: false` 表明数据由源码、模型、文档和 mock 测试合成。没有使用真实服务抓包、人员、地址、账户或凭据。表单、流程和字段的固定定义 ID 保留，以便后续核对版本。`FIXTURE_*` 和其余数据 ID 都是合成占位值，禁止传到真实服务。

## Fixture 入口

| 文件 | 内容与用途 |
| --- | --- |
| [auth.json](../../tests/fixtures/oa/auth.json) | 取码、换票、刷新、历史拼写、嵌套业务错误、成功标记但关键字段缺失 |
| [person.json](../../tests/fixtures/oa/person.json) | 按 OA ID 与正式姓名查询、完整分页、模糊结果、空结果、重复人员和无效 ID |
| [workflow-read.json](../../tests/fixtures/oa/workflow-read.json) | 待办、空页、详情、拒绝、异常结构与大整数精度 |
| [home-travel-expense.json](../../tests/fixtures/oa/home-travel-expense.json) | 候选模板和字段字典、两类上传、保存型 OCR、草稿创建与修订、提交及回查 |
| [travel-expense.json](../../tests/fixtures/oa/travel-expense.json) | 用户指定实际差旅报销后的首模板源码候选；41 字段、3 子表、30 份来源摘要及独立协议样例，尚非目标生产核验 |

`request.path` 相对于 profile 的 OA OpenAPI base URL，保留其 `/papi/openapi` 等前缀。`request.json` 描述 JSON 对象；`request.jsonText` 是必须保持的 JSON 文本，用于验证上游要求数字且超出 JavaScript 安全范围的字段。`request.multipart` 用结构描述应发送的表单 part，文件对象只是名称、媒体类型及 fixture 标记。`response.httpStatus`、`response.body` 供测试服务器返回；样例中的 `expect` 是验证场景名称，公开错误码以华清运行时契约为准。

在固定来源的检出目录核对单项摘要时可运行 `git show COMMIT:PATH | shasum -a 256`。按 fixture 逐项验证摘要、HTTP 方法、路径前缀、字段类型、认证注入位置、请求次数及输出脱敏。源码 fixture 通过后再单独记录真实环境验收。

## 认证与应用会话

| 动作 | 线协议 | 成功与安全条件 |
| --- | --- | --- |
| 取授权码 | `GET /oauth2/authorize`，query `corpid`、`response_type=code`、`state` | JSON `code` 非空、600 秒且一次性。`state` 为不超过 128 位的 ASCII 字母数字；xasp 响应模型无已核验回显 |
| 换票 | `POST /oauth2/access_token`，JSON `app_key`、`app_secret`、`grant_type=authorization_code`、`code` | `accessToken` 或旧拼写 `acessToken`、`refreshToken`、`expires_in`。换票不确定后弃用旧 code |
| 刷新 | `POST /oauth2/refresh_token`，JSON `grant_type=refresh_token`、`refresh_token` | 支持 access/refresh 轮换。缓存作用域隔离，跨进程锁内重读并更新。响应不明时不覆盖新会话 |
| 调用 | M2 业务用 query `access_token`；M3 两个发票端点分别在 multipart、JSON body 注入同名字段 | 不允许业务输入提供或覆盖凭据，取得有效凭据后再发送，重定向不转移凭据 |

xasp 默认 access 7200 秒、refresh 本地估计 86400 秒，提前 60 秒视为待续期。真实续期与共享应用跨机器行为待 M2.2/M2.5 验证。应用认证响应不包含人员主体。华清 `auth status` 默认只读缓存，`remoteVerified: false`；`doctor --provider oa --live` 可用已配置操作者的待办首页一条记录作最小探针，单次成功只证明该调用成功。退出解除本地引用，远端撤销能力另验。错误解析识别 HTTP 错误、顶层和嵌套 `message.errcode`、字符串或数字零、关键字段缺失；按端点另验允许的差异。反向代理、客户端日志和错误 URL 不留 token、授权码、应用秘密及敏感表单。

认证源码（xasp `packages/sdk/src/oa_sdk/api/auth/service.py:50`） 本地缓存（xasp `packages/sdk/src/oa_sdk/_token_store.py:160`） 状态契约（xasp `docs/reference/cli/auth.md:23`）

### 独立认证模块契约

`src/providers/oa/auth.ts` 实现 `OaAuth.getCode/exchangeCode/login/refresh`。取码与令牌响应均交给受保护的凭据存储。`src/providers/oa/transport.ts` 集中处理固定认证端点及带凭据的业务请求。业务入口取得有效应用令牌后才能发送。认证模块独立于 A 用户、OA 操作者和 Harness 文件。

| 原子命令 | 操作 ID | 执行边界 |
| --- | --- | --- |
| `oa auth get-code` | `oa.auth.code.issue` | 调用取码端点，保存选定 profile 的一次性授权码，仅返回状态及本地到期时间。 |
| `oa auth token` | `oa.auth.token` | 消费同一 profile 的有效码后调用换票端点。并发或丢回执时旧码不会重放。只返回应用会话状态。 |
| `oa auth refresh` | `oa.auth.refresh` | 仅在应用会话临近到期时发起续期，`renewed` 表示本次调用完成实际续期。业务请求也使用同一会话管理器自动续期。 |

`auth login` 仍提供组合入口。三个认证动作均只通过 CLI 调用，授权码和原始令牌留在凭据存储内。`auth logout` 也清除选定 profile 的待兑换授权码。

默认 HTTPS，test 环境允许既有 localhost/127.0.0.1/[::1] HTTP 测试入口。对已经授权的内网 HTTP 部署，连接必须显式声明 allowPrivateHttp=true，且原始 authority 的主机部分必须是标准点分 RFC1918 IPv4，和 URL 解析后的 hostname 一致；整数/十六进制/八进制/短写/编码主机、DNS、公网和 IPv6 均不进入该例外。开关严格为布尔值，默认 false；不自动换协议或环境。固定 origin/前缀、禁止 URL 内凭据和全部重定向的规则保持不变。HTTP 中的应用秘密、令牌和业务数据不加密，网络保护属于部署条件，地址范围检查不能替代它。

- code、应用凭据与 token 必须非空、不含空白/控制符且不超过 16384 字符。标准与旧 access 拼写均非空时必须相同；标准字段缺失/空字符串可回退旧拼写。
- `expires_in` 必须显式返回正的安全整数秒数，不接受数字字符串；缺失不采用旧 SDK 的 7200 秒默认值。到期时间从换票/刷新发起时刻计算，超过安全整数或接收时已耗尽均失败。refresh 必须返回完整令牌对，可原样返回也可轮换，不猜测缺失的 refresh 值。
- 成功必须有顶层 `errcode` 或 `message.errcode`，只接受数值 `0` / 字符串 `"0"` 为成功；两个同时存在时须一致。缺失、类型错误或冲突为协议错误，非零为认证/业务拒绝。数字文本下溢不能伪装成零。流程 `rightMenu`、`batchVerifyMustField`、`canFlowNextNode` 、`getSubmitShowNodes`、`getSelectFlowNodeInfos` 和 `getRejectNodes` 使用文档约定的 `code=200,status=true,fail=false,data` 信封，并按各接口验证业务数据；上游返回的失败消息不会进入公开错误。
- 内部业务输入不允许在 query/JSON（包括嵌套字段）携带 access/refresh、app key/secret 或 authorization。参数在等待凭据前快照；认证动作限制固定字段和 grant 类型。没有可指定任意 URL/header 的公共命令。
- 默认 30 秒总 deadline，认证两阶段共用预算；包含取得凭据、响应头、流读取与解析完成核验。外部取消不发送后续请求。默认响应上限 4 MiB，最大可配置 16 MiB，UTF-8/JSON/根对象异常拒绝，超限及取消关闭流。所有 3xx 拒绝，不自动重试或自动刷新。
- 接收超长 JSON 整数时使用 Node 24 的原始数字文本保留为字符串；非有限、不安全指数数值拒绝。业务输入中的不安全 JS 整数拒绝发送。需要数字线协议的 operator ID 由 M2.3 的字段编码实现，不允许先转为有损 Number。

| 错误 | 退出码 | 含义 |
| --- | --- | --- |
| `OA_REQUEST_INVALID` / `OA_AUTH_CONFIG_INVALID` | 2 | 连接、路径、参数或应用凭据结构无效 |
| `OA_AUTH_FAILED` / `OA_REFRESH_TOKEN_INVALID` | 3 | HTTP 401、认证业务拒绝、未取得会话或无效刷新输入 |
| `OA_PERMISSION_DENIED` | 4 | HTTP 403 |
| `OA_HTTP_ERROR` / `OA_RATE_LIMITED` / `OA_TIMEOUT` | 5 | 网络、HTTP/重定向、流中断、HTTP 429 或总时限 |
| `OA_PROTOCOL_ERROR` / `OA_AUTH_RESPONSE_INVALID` / `OA_BUSINESS_ERROR` | 6 | 格式、认证必需字段或业务拒绝 |
| `CANCELLED` | 130 | 调用方取消 |

上述传输错误均不标记可重放，不附带原始 URL、响应、异常 cause 或上游错误文本。凭据回调的失败固定为 `OA_AUTH_FAILED`，具体凭据诊断在登录/引用解析入口处理。测试用公开模块接口、来源 fixture 和本机 loopback HTTP 服务；它们不证明真实 OA 的认证及权限可用。

### 持久化应用会话

`OaSessionManager` 的 login/getToken/logout/status 集中管理共享应用缓存；CLI 生命周期经 `runOaAuth` 接入同一运行时和目录。标准调用输出、配置与存储选项见 [CLI 契约](cli.md) 和 [使用说明](../../README.md)。

| 行为 | 本地保证 |
| --- | --- |
| 登录 | 解析显式引用；相同应用复用有效缓存、临近到期串行刷新；首次派发前即登记 profile 绑定，使请求中断可被 status/logout 找到 |
| 业务取票 | profile 必须已登录；等待锁后重读版本；提前 60 秒续期；uncertain、缺失槽、后端不符及绑定冲突均拒绝，不自动新取 code |
| 轮换 | 先记录派发，再调用；新秘密以 UUID 槽持久化，generation 条件发布；旧版本入持久清理队列；租约失效的响应不能覆盖后继版本 |
| 状态 | 只读 SQLite，无网络/秘密解析。显示缓存期限、配置的 operatorId 和 cleanupPending，remoteVerified 固定 false；不据此声称人员或权限已认证 |
| 退出 | 非最后绑定只解绑；最后绑定在持久删除意图之后清除当前及旧槽，再原子解绑。失败保留恢复状态；迟到删除仅影响旧 UUID，不影响新建版本 |
| 恢复 | 丢失响应、失效派发租约、保存结果不明均阻止旧 refresh 重放；显式 login 申请新 code，明确退出失败可修复存储后再 logout |

`AUTH_SESSION_UNCERTAIN` / `AUTH_COMMIT_UNCERTAIN` 为退出 11，外部超时不能盖掉未决状态。已知 OA_AUTH_FAILED/权限/限流错误保留原退出码。`OA_LOGIN_REQUIRED`、`AUTH_STORE_MISMATCH`、`AUTH_SESSION_CHANGED` 为退出 3；`AUTH_BINDING_CONFLICT`、`AUTH_ENVIRONMENT_CONFLICT` 为退出 2。所有会话变更失败均不承诺安全重放。

连接的应用作用域包含环境、origin/路径、tenant、corpid 和实际应用凭据版本；引用名称和 operatorId 不参与应用会话身份。profile 绑定按配置 realpath/profile/provider 识别，改名的引用仍可找到旧会话；换应用必须先退出。同一状态根目录登记实际应用凭据的测试/生产归属，跨机器隔离属于真实部署验收。

认证预算覆盖锁等待、存储操作及网络；租约长于预算 5 秒，不通过延长租约允许已过期执行发布。SQLite 使用 WAL/FULL，状态读取不创建库或隐式迁移；schema 1/2/3→4 的写入口事务迁移保留业务执行、认证及人员核验证据。v4 为新执行增加只读恢复绑定，不为历史执行补造绑定。主密钥不可用时拒绝解密或降级，令牌与应用秘密不写入 SQLite、日志和公共输出。多存储之间没有原子提交：写槽完成但还未登记引用时发生硬杀可能遗留密文；该残留不是可用会话，不能凭它继续刷新。

本地进程与 loopback 验证只覆盖协议和协调行为；目标 OA 的应用实际 TTL、共享凭据跨机器轮换、人员权限和 live 探针依赖 E1/E2 及 M2.3–M2.5。

## 人员、待办与详情

| 操作 | 请求 | 响应与处理 |
| --- | --- | --- |
| `oa.person.resolve` | `POST /api/hrm/restful/queryEmployee`，body `ids[]` 或 `nameLikeList[]`、`current`、`pageSize`；按 ID 可用 `returnFieldList` 取 `id/username/department` | `message`、`data.{current,total,pageSize,data[]}`；人员标识只取原始 `id`，不取 `user_id` / `userId`，查询只验证记录存在 |
| `oa.workflow.todo` | `POST /api/workflow/list/paService/v1/getToDoWorkflowRequestList`，body `userid`、`pageNo`、`pageSize`；`userid` 为 OA 人员 ID 的 JSON 整数 | `message`、`data[]`；保留有界结果。xasp 的此响应模型无总数或下一页字段，满页可按页预算再请求一页，短页结束；不能凭满页声称一定还有记录 |
| `oa.workflow.detail` | `GET /api/fna/workflow/core/paService/v1/getWorkflowRequest`，query `userid`、`requestId` 字符串 | `message`、可随模板变化的 `data`。最小输出识别 `workflowBaseInfo` 或已核验顶层请求标识、流程、状态；`formData.dataDetails` 是细节来源，不能凭状态猜业务动作是否成功 |

按姓名查询时，完整读取服务端分页，拒绝页失败、总数漂移或返回数不足。对全量原始条目先按正式姓名 NFC 规范化、去首尾及折叠空白后做完全相等判断。必须恰好一个原始候选，再验证该候选 `id` 是合法非空十进制字符串、没有首尾空白，且全量原始结果中该 ID 不重复。拒绝拿相似姓名、A 用户名、材料姓名或表单字段选择操作者。按 ID 核验同样要求唯一且原始值一致。CLI 公开 ID 用字符串，线协议明确要求 JSON 数字时须无损发出十进制数值，不用普通 `Number` 对超长 ID 往返转换。

人员查询源码（xasp `packages/sdk/src/oa_sdk/api/person/service.py:119`） 人员字段依据（xasp `skill/common/oa-shared/references/identity.md:12`） 待办源码（xasp `packages/sdk/src/oa_sdk/api/workflow/service.py:1328`） 详情源码（xasp `packages/sdk/src/oa_sdk/api/workflow/service.py:1623`）

### 人员解析和操作者核验实现契约

`OaPersonResolver` 只依赖所属 OA 请求接口。公共调用固定每页 100 条，最多 100 页 / 10000 条；每页 current/pageSize 必须对应请求，total 为稳定的非负安全整数，返回条目数须等于该页应有数量。超限、缺页、总数漂移及中途错误均失败，不根据已读部分选择人员。姓名输入最多 256 个 Unicode 字符，规范化后完全相等；只返回 operatorId 和规范化姓名。

人员 ID 必须来自原始 JSON 字符串 id，是 1–128 位无前导零的正十进制数。数字类型（包括看似可安全转换的数字）、空白、符号、指数和其他人员字段都不作为候选 ID；相同 ID 在其他原始结果中出现也拒绝。人员调用使用严格数字解析，超长数字响应直接报协议错误，避免通用传输的无损转字符串行为掩盖原始字段类型。

`withOaClient` 固定一次 profile/config/env，复用会话管理器；未登录、应用错绑、缺秘密和 uncertain 均在人员 HTTP 前失败。每页取票及全部分页共享总预算，不自动重新登录。认证明确错误与退出 11 不被同步发生的取消覆盖；本地 deadline 为退出 5，调用方取消为 130。

`verifyOaOperator` 只按配置 operatorId 重新请求人员，成功保存 profile binding、应用 scope、连接上下文摘要、operatorId、起止时间及来源，不保存姓名和通讯录。上下文包含连接标签、环境、规范化目标、tenant、corpId 和凭据引用；改变引用也要求重新核验。核验窗口从请求前开始计时，固定 15 分钟；时钟倒退或响应超过窗口拒绝。

核验尝试在网络请求前以事务记录。一个 binding 只有最新、active 的尝试可提交和读取成功记录，起点必须严格晚于上一轮；同毫秒并发请求会明确拒绝。开始新核验立即使旧成功证据不可用，较新失败不会让迟到旧响应恢复证据。退出与尝试失效在同一事务内提交，保留时间戳防止相同应用重登后旧结果复活；保留的历史元数据不作为当前证明。不同 profile 分别保存证据，共享应用 token 不共享操作者核验。

已核验操作者的 query/json helper 在注入前复查期限、绑定和当前成功证据。query 注入字符串 userid，JSON 注入 Node 24 原始十进制数字 token，支持 19 位及更长 ID，不经过 Number。普通顶层 userid/userId/operatorId 等覆盖字段被拒绝；业务使用这两个 helper，后续待办/详情仍归 M2.4。show 的 verified 只是本地历史证据，verify 与注入均不证明使用者拥有员工权限，权限标志固定 false。

| 错误 | 退出码 | 含义 |
| --- | --- | --- |
| `OA_PERSON_INPUT_INVALID` / `OA_OPERATOR_REQUIRED` / `OA_OPERATOR_INVALID` / `OA_OPERATOR_OVERRIDE` | 2 | 选择器或显式操作者无效、试图覆盖 |
| `OA_OPERATOR_NOT_FOUND` / `OA_OPERATOR_AMBIGUOUS` / `OA_OPERATOR_ID_INVALID` | 6 | 无精确候选、多个原始候选或非法/重复 ID |
| `OA_PERSON_RESPONSE_INVALID` / `OA_PERSON_PAGINATION_INCOMPLETE` / `OA_PERSON_LIMIT_EXCEEDED` | 6 | 响应结构、分页完整性或边界失败 |
| `OA_IDENTITY_CLOCK_INVALID` / `OA_IDENTITY_CHANGED` / `OA_OPERATOR_VERIFICATION_STALE` | 6 | 时间、并发/会话变更或注入前证据已失效 |
| `IDENTITY_COMMIT_UNCERTAIN` | 11 | 本地尝试/成功记录保存结果不明，先读取 show |

以上保证由公开模块测试、原生 SQLite、多连接竞争及合成本机 HTTP 证明。目标 OA 的具体人员分页结构和人员级访问控制仍需 M2.5 真实验证。

### 待办与详情实现契约

`OaWorkflowReader` 统一处理两项读取的分页、投影、重试和操作者检查。CLI 与 API 都经 `withOaClient` 及 `verifyOaOperator`，每次调用重新人员核验；人员响应按原始字符串 ID 严格解析，两类业务响应均开启数字原文保留，申请单 ID 只接受规范十进制表示，避免小数 ID 或金额内容在 JSON.parse 时舍入。人员核验的本地保存不作为业务读取成功。

待办页码为 1–1000000，默认 1。pageSize 为 1–100，默认 20。默认读一页。all=true 时最多 100 页 / 10000 条，默认 10 页 / 1000 条。每页 data 必须是数组且长度不超过请求页大小。requestId 必须可无损解释为正十进制 ID，名称和 workflowId 可缺失。同一次聚合重复 ID 拒绝，不能去重后隐瞒页漂移。单页和聚合遇短页/空页才证明自然结束。条数预算只在完整页间生效，容不下完整下一页即停止。累计投影最多 8 MiB。

2026-11-07 目标生产环境核实：待办行使用 `requestid`、`requestname`、`workflowid` 全小写字段。读取器同时兼容此前源码 fixture 的 `requestId`、`requestName`、`workflowId`，公开输出保持后者。只接受这三组已核实的别名；双方非空值须经各自类型/精度/长度校验后相等，冲突或任一非法值拒绝，不能用另一字段掩盖非法响应。缺少合法 request ID 仍失败。详情继续使用已有 camelCase 契约，未扩大为任意大小写兼容。

待办条目包含 `requestMark` 审批编号、`requestName` 标题、`creatorName` 发起人、`currentNodeNames` 当前环节、`receiveTime` 接收时间和 `pcUrl` PC 端地址，并保留供后续操作使用的 `requestId` 和 `workflowId`。审批编号、发起人或接收时间在 OA 未提供时为 `null`，接收时间保留 OA 的显示格式。每页请求通过 `condition.resultDataParam.needCurrentNode:true` 获取 `currentNodeInfo`，只输出其中的 `nodeName`。并行节点按 OA 顺序返回不同的节点名称，OA 未提供节点时为 `[]`。所有列都来自同一页，列表无需逐单读取详情。供应方待办列表（OA OpenDoc `840713653327593472`）

`pcUrl` 始终作为字符串或 `null` 返回，取自待办接口同一条记录，CLI、API 与 MCP 使用相同契约。OA 未返回、返回 `null` 或仅空白内容时为 `null`；有效地址保留 OA 原串及编码，最长 16384 字符。支持绝对 HTTP(S) 地址，或以单个 `/` 开头的站内根相对地址；根相对地址需在相应 OA 网页站点打开。禁止协议相对地址（`//...`）、危险协议、用户凭据、反斜杠、空白和控制字符，以及携带 OA 凭据的查询或片段参数、活动会话令牌回显。无效非空链接使读取失败，不返回泄露的内容。CLI 不访问此地址，不追加认证信息，不按申请单 ID 拼造替代链接。

待办列表可用 `--request-name` 按标题筛选，用 `--workflow-id` 按精确流程模板筛选。两个条件可组合，例如 `oa workflow +todo --workflow-id "$WORKFLOW_ID" --request-name 差旅`。OA 在分页前应用 `condition.requestname`、`condition.workflowid`。指定准确模板时，CLI 传 `condition.resultDataParam.needSpecificWfIds:true`，并核对返回行的流程 ID。游标绑定下一页、页大小、profile、连接、应用、操作者和本次筛选条件。继续读取时保留原条件，省略显式页码和页大小。页位置随 OA 实时数据变化。分页结果位于 `data.pagination`。满页停止返回 `hasMore:null`、`truncated:true` 和 `nextCursor`。短页结束返回 `false/false/null`。网络失败和超时报错。供应方待办列表与精确工作流参数（OA OpenDoc `840713653327593472`）

详情只从 `data.workflowBaseInfo.requestId` 或 `data.requestId` 取申请单 ID；同时存在必须一致，且等于请求值，不取 message 内追踪字段。workflowId、requestName、flowStatus 只取 workflowBaseInfo；缺失不猜测。flowStatus 为对象时读取 code/desc，为字符串时作为 label，数值 0 不丢失。formData 未提供 dataDetails 时输出 null，显式空数组保留空数组。

每个详情字段投影 detailId、rowId、fieldId、subFormId、dataIndex、dataKey、title、type、content、options；支持 formField.id/fieldId、subForm.id/subFormId，双来源冲突拒绝。字段/选项 ID 可为供应商字符串编码；申请单/流程 ID 则为正十进制。dataIndex 只能为正安全整数或空；没有子表索引时不自行推导。dataOptions 支持数组及旧单对象，投影 optionId/content/type。content 只支持字符串、布尔、空或数值原文，拒绝嵌套对象/数组；每份详情最多 1000 字段，每字段 1000 选项，文本 content 最多 65536 个 UTF-16 单元，其他展示文本最多 4096。未知字段不透传，单响应仍受 4 MiB 上限约束。这是读取投影，未复制旧项目的报销合计和主子表业务诊断。

工作流读取器将安全重试用于待办、单据列表、详情及签字意见分页。每次读取最多发起 3 次请求，第一次重试前至少等待 100ms，第二次至少 200ms。内部 `OaHttpError` 只携带 transient 和可选 retryAfterMs，不含 URL/正文；网络连接/断流及 HTTP 408/429/500/502/503/504 可重试，重定向、其他 HTTP、认证、权限、业务/协议、取消和 uncertain 不重试。Retry-After 合法秒数或 HTTP-date 与默认等待取较大值，不截短；剩余预算不足以等待则返回当前错误。传输本身不重试，认证和人员查询不被此策略重放。公共 retryable 仍保守为 false，调用方不得据此恢复写入。

读取错误另包括 `OA_WORKFLOW_INPUT_INVALID` / `OA_WORKFLOW_CURSOR_INVALID`（2），`OA_WORKFLOW_RESPONSE_INVALID` / `OA_WORKFLOW_PAGE_CHANGED` / `OA_WORKFLOW_LIMIT_EXCEEDED`（6）。HTTP 401/403 与非零业务码保持既有映射；成功标记下的空/不明详情是协议错误，目标不存在的真实码仍待联调。

### 显式 live 诊断

`doctor --provider oa --live` / `api call system.doctor` 的 live=true 分支复用同一 workflow 编排：固定一次连接/环境/应用/操作者，稳定已登录应用会话，重新人员核验，再执行 todo({page:1,pageSize:1})。没有第二次读取默认 profile 或重新加载连接来拼报告，不另外实现认证、HTTP 或重试。成功后的 checkedAt 和作用域信息来自这次调用；人员核验提交不代表探针成功。

探针只取待办首页，空页和一条合法记录均通过；满页的未知 hasMore 不导致再翻页。最多 3 次安全业务尝试，人员及认证仍保持原策略，所有步骤/等待共用总预算。报告丢弃读取数据，保留操作、页参数、检查时间和固定 profile/connection/operatorId；remoteVerified=true 限于此次读取，permissionsVerified 恒为 false。没有把成功写成持久的“系统健康”状态，auth status 的 remoteVerified 仍为 false。

无 live 时保持本地诊断，不读秘密/状态库或发送请求。未登录、缺少操作者、人员异常、权限拒绝、错误结构、超时/取消及 uncertain 均原样失败，不把诊断失败降级成成功。补充的修复提示使用固定安全文本；不会为了探测而换协议、换操作者、自动重新登录或读取更多业务内容。

### Workflow 字段元数据

`oa workflow fields --form-id ID` / `oa.workflow.fields` 通过 `GET /workflow/v2/getFieldById` 读取指定表单，query 为 `id`、已核验的 `userid`、运行时注入的 token。只接受顶层 `formFields` 数组，返回 `fieldId/dataKey/componentKey/required/deleted/subFormId`；最多 1000 项，无自动重试。主表 subFormId=-1，子表为正十进制 ID，缺失为 null；布尔字段只接受布尔或缺失。无损保留原始数字 ID，拒绝重复或非法 ID，不从嵌套 `subForm` 猜测。

2026-11-07 生产 A/B 诊断确认：该端点返回 `text/json;charset=UTF-8`，`Accept: application/json` 导致 -10 / Could not find acceptable representation；按源 httpx 默认改为 `Accept: */*` 后取得 49 个字段。中央传输采用此兼容头，仍只解析有界 UTF-8 JSON，不接受 HTML、非 JSON 或任意响应透传。见 实际诊断（内部验收记录）。字段查询成功不等于 workflow/form 绑定、写权限或业务完整性验证。

### 搜索可发起流程

`oa workflow search --keyword '差旅报销' [--limit N] [--resolve-form] [--include-out-of-scope]` 对应只读操作 `oa.workflow.search`。输入为 `{keyword,limit?,resolveForm?,includeOutOfScope?}`，默认返回 20 条，最多 50 条。默认输出为 `{items,matchCount,truncated}`。每条候选包含流程全名、精确 `workflowId` 及列表直接提供的 `formId`。列表未提供表单 ID 时，该值为 `null`。

搜索“差旅报销”时，按模板身份列出当前操作者可发起的普通差旅费报销和个人往返居住地费用报销。默认候选排除科研项目差旅费报销、往返居住地费用汇总报销。`includeOutOfScope:true` 将符合这次搜索且当前操作者可见的范围外模板加入候选，每项附 `businessScope:"out-of-scope"`。`matchCount` 和 `truncated` 均按本次查询范围计算。范围外候选即使是唯一项，`resolveForm:true` 仍返回 `resolvedForm:null`。

OA 的“前台可发起工作流列表”（文档 `840714112855539713`）提供个人和团队范围。普通关键词在返回的流程名称上做 Unicode NFKC、去首尾空白、不区分大小写的子串匹配。按流程 ID 去重，完整名称匹配优先，其余按归一化全名和 ID 排序。不同 ID 的同名候选分别保留。`matchCount` 是截断前的匹配总数，零匹配返回空列表。OA 的“所有流程列表”（文档 `840713485857423360`）中 `condition.requestname` 搜索申请单标题，供实例查询使用。

启用 `--resolve-form` 或传入 `resolveForm:true` 时，搜索总共命中一个模板且该模板在业务范围内，会在同一次调用里返回 `resolvedForm`，结构与 `oa.workflow.form.resolve` 相同。解析沿用本次已核验的操作者与可发起列表，复用下文的表单证据及冲突规则。列表或配置已有表单 ID 时，正常会话的读取链包含一次人员核验、两个范围的流程列表和一次字段读取。表单绑定无法核实时返回解析错误。

零条或多条匹配时，`resolvedForm` 为 `null`，回执仍保留搜索结果。唯一性的判定使用截断前的 `matchCount`，即使 `--limit 1` 也要由用户从多条候选中选定。选定后按 `workflowId` 调用 `oa workflow resolve-form`，比较多个流程时分别按 ID 读取。省略 `resolveForm` 或传入 `false` 时只返回原搜索结果。

### 解析流程表单

`oa workflow resolve-form --workflow-name NAME` 或 `oa workflow resolve-form --workflow-id ID` 对应只读操作 `oa.workflow.form.resolve`。输入为 `{workflowName}` 或 `{workflowId}`，返回 `{workflowId,workflowName,formId,source,fields}`，其中 `workflowName` 可为空，`fields` 使用同一字段元数据契约。所有步骤固定同一 OA 连接和已核验操作者。

1. 通过 `POST /api/workflow/list/paService/v1/getCreateWorkflowList` 查询 OA 原生个人及团队可发起流程，`wfpCode` 分别为 `0` 和 `1`，均设 `loadOfsFlow:0`。按完整名称或精确 ID 选定唯一流程。
2. 优先使用可发起列表直接返回的 `formId`，校验与已配置的绑定一致，来源为 `creatable-list`。列表未给出表单 ID 时，使用当前连接里该流程唯一一致的绑定，来源为 `configured`。部署方负责核实配置中的流程与表单对应关系。
3. 前两种来源缺失时，先按流程 ID 调用 `getFormInfo`。唯一启用的工作流主表返回 `source:"enabled-form"`，首次办理可以直接读取定义。兼容旧环境时，历史实例解析通过 `POST /api/workflow/list/paService/v1/getAllWorkflowRequestList` 有界读取当前操作者可见的申请单。`condition.workflowid` 固定为所选流程 ID，`condition.resultDataParam` 请求 `needSpecificWfIds:true` 和 `needFormId:true`。详情需确认申请单、流程和表单的对应关系，来源为 `workflow-instance`。零条可见记录时仍需明确的绑定证据。
4. 使用同一个 `OaFormReader` 读取 `formId` 的实时字段定义。遇到流程歧义、证据冲突或无法核实表单时返回错误。草稿写入另按对应操作核验授权、模板及字段约束。

## 独立流程草稿操作

通用草稿按当前 OA 操作者、流程 ID 和 OA 表单定义确定。对范围外模板发起新的建稿、通用续填或通用首提请求，返回 `OA_WORKFLOW_OUT_OF_SCOPE`。范围校验覆盖预演、直接执行、准备和应用，即使持有旧计划也会在新增 OA 写入前停止。已成功执行的同键重放返回原回执，已有单据和执行仍可只读回查。普通新流程可以直接使用 `oa workflow form context --workflow-id WORKFLOW_ID` 读出主表和明细字段。测试和生产均无需逐表配置 `workflowDrafts`。已有连接内的表单绑定可继续用于一致性核对、历史执行恢复和已配置的正式首提。[填写上下文](#通用草稿字段回读与首次提交边界)

新建前按操作者可发起列表与该流程的启用主表核对目标，现场字段定义提供 ID、所属主表或子表及控件类型。CLI 根据支持的控件编码用户提供的值，将 OA 自动带出的值留给表单。金额还需核实原生类型及扩展。历史参考单及当前可编辑草稿各自核对归属。现场草稿用例（内部验收记录）

`oa workflow draft create` 接收 `{workflowId,fields:[{fieldId,value}],allowIncomplete?:true}`。先用 `operations prepare` 核对当前 OA 身份和表单，再以原输入与执行 ID 调用 `operations apply --yes`。仅保存时使用 `isnextflow=0` 和 `isVerifyPer=1`。要先开一张空草稿，传 `fields:[]` 和 `allowIncomplete:true`。缺项随回执报告，OA 拒绝暂存时返回实际错误。`--dry-run` 离线检查输入结构和流程业务范围。

返回 `requestId`、`formUrl`、`draftSaved`、`readback`、`execution`、`dryRun` 和 `oaContext`。`live` 核对同一 OA 单据的 ID、流程、表单、操作者、草稿状态及已写入值，并在 `draftAssessment` 中报告 `continuation` 和 `missingRequiredFieldIds`。`editable` 需要同一操作者可编辑及有效的流转记录证据。`blocked` 表示 OA 明确禁改，`unverified` 表示续填所需证据不全。`missingRequiredFieldIds:null` 表示无法完整评估。`cached` 的草稿保存回执来自成功历史，当前可编辑性需实时检查。未知单号的执行保留未决。

普通草稿新建和续填均在 `readback:"live"` 的 `draftAssessment.verifiedMainFieldIds` 中列出本次输入且经 OA 逐项回读匹配的主表字段 ID。可用原输入报告这些字段的已填值，附上 `receipt.requestId` 和 `receipt.formUrl`。空白草稿、仅处理明细时该列表为 `[]`。预览和历史缓存返回 `draftAssessment:null`。用户要求刷新或查看其他字段时可再按单号查询。

升级发起权限校验前的历史成功执行可按同键读取，已派发执行仍可按原输入回查。旧版仅准备的草稿计划须按当前契约重新准备。

`oa workflow form fill`（`oa.workflow.form.fill`）更新当前操作者可编辑草稿的主表或明细。主表输入 `{workflowId,requestId,fields:[{fieldId,expected,value}]}`，`expected:null` 匹配已读回的空值。操作复核绑定、草稿属主、字段类型及原值，按 OA 应用和单号占用目标，再向 `saveFormData` 提交指定字段。写后回读同一单据核对目标值及保全结果。确认回读后才释放占用。丢回执时可按原执行和单据 ID 只读回查。共享状态库的操作共用目标占用。其他状态库或 OA 网页直接写入需按供应方版本或冲突行为核对。

草稿续填快照排除流程（`Workflow`）及发票（`EinvoiceComponent`）浏览器选项 `optionObj` 直属的 `costTimeInfo`：它是 OA 每次查询生成的耗时诊断，不是表单业务值。选项 ID、显示内容、票号、金额、购买方、其他选项属性、嵌套属性和行身份仍完整进入计划指纹。耗时变化不再引起保存后未决或阻止只读恢复；真实业务变化仍停止派发或保留未决状态。历史执行仍须按原输入和原指纹核对，不将当前值直接认定为旧执行成功。

### 通用草稿字段回读与首次提交边界

普通主表的 `FileComponent` 使用 `{fileIds:["正式文件ID"]}`。PDF 或 Word 原件可先通过 `oa file upload` 得到上传回执。已有回执可直接复用。建稿和续填均按当前表单的精确字段 ID 绑定文件。派发前调用文件元数据接口确认新增文件在当前 OA 应用、租户和操作者范围内可读，且文件属于 `document` 模块。OA 文件 ID 使用正数 Long 的十进制字符串，每栏至多传 32 个不同 ID，具体附件格式、文件大小和数量还受 OA 业务配置约束。

`form context` 在可编辑草稿中返回附件栏当前 `fileIds` 或空值。续填传原值 `expected` 和包含原文件及新增文件的完整 `value`。原栏为空时用 `expected:null`。保存时保留原文件的顺序，向目标栏写入 `dataOptions[].optionId`。写后按同一单据回读精确的附件集合和未改动的其他栏位，目标附件字段通过校验才进入 `verifiedMainFieldIds`。无法解析的历史附件栏返回 `blocked`，同单其他字段仍可读取。通用附件写入用于普通主表新增或追加，以及[普通出差申请草稿](#普通出差申请草稿)指定附件栏的同单追加。回执未决时沿原执行只读回查，已知候选单也可通过 `draft inspect` 核对附件 ID。

多行文本 `TextArea` 或 `Textarea` 可以包含换行。例如采购需求审核表的「项目概况」和「采购内容」。定制 OA 的保存接口接受 `dataDetails[].content`。同单详情可将已保存的纯文本放在 `dataText.content` 中，CLI 按原文核对换行。带格式的富文本由对应编辑控件处理。供应方保存表单示例（OA OpenDoc `908574153818660864`）

普通流程按主表字段 ID 和现场原生 `Money` 类型识别金额。该字段用于已核实可写、由表单确定币种的金额，例如业务接待的预计费用。创建时传 `value`，续填时还需提供原 `expected`。两者使用普通十进制文本，空白原值用 `null`。零元 `"0.00"` 是一个明确的金额；只有业务已经确认零元时才可填写。OA 通过 `content` 接收金额，回读允许小数尾零差异，有效数位须逐位相符。需要显式选币种或换算的字段由相应业务流程办理。归档中的旧执行按原模板配置查询和回查。供应方保存表单接口（OA OpenDoc `908574153818660864`）

续填时，若这一格带有币种或其他非空金额扩展，`oa workflow form context` 返回 `cliInput:"blocked"`。需要回到对应币种的业务流程处理。CLI 的普通金额输入拒绝 JSON 数字、科学计数法和千位分隔符。

含金额的操作还检查 `getFormInfo` 中该主表字段的字段类型和原生类型。已配置参考单时，同时检查已有参考行。业务接待的「费用合计」在 `getFieldById` 和 `getFormInfo` 中均标为非必填，实际发起节点在页面上标了必填星号。表级元数据没有提供该字段的节点编辑权限、公式、币种或小数位数。发送前须按模板核实用途，保存后核对同单值；首提前仍以节点必填检查为准。

当前表单中的 `Select`、`RadioBox`、`CheckBox`、`Employee`、`Department`、`Subcompany` 使用 `{optionIds:["正式ID"]}`。新建传 `value`，续填还须传 `expected`（原格为空用 `null`）。多选按 ID 集合核对，单选、人员、部门和单位控件每次各选一个 ID。`oa workflow form options --field-id FIELD_ID` 调用 `POST /api/workflow/core/paService/v1/getFieldOption`，分页保留 OA 原始 ID 字符串，包含选项 `"0"`。派发前再次验证选项或人员、组织目录以及模板控件类型。草稿的 `dataOptions` 必须回读相同正式 ID。候选被撤销、类型变化或原值不符时停止派发。节点权限与 OA 业务校验以实际响应为准。选项接口（OA OpenDoc `908574870960758785`）

通用新建根据当前模板的主表名称、控件类型及允许写入范围填入唯一匹配的发起人／申请人、发起／申请单位、部门和日期。人员取当前连接用 `queryEmployee` 核验的 OA 操作者，部门和归属单位取用 `queryOrg` 核验的正式 ID。日期控件使用准备执行当日的北京时间日期，按原执行重试和回查时沿用该日期。调用方明确提供的合法值优先。角色重名、控件类型不同或身份资料不足时保留待确认项。差旅专用入口继续按其业务规则核对出差人和日期，并使用核验过的发起组织。

创建派发已提供的合法主表字段和适用的账号默认值。发送给 OA 的字段值须逐一匹配，并记录在 `verifiedMainFieldIds` 中。OA 回读若有其他默认选项或明细，根据表单元数据核对其归属。已允许暂缺的文本、日期或数字若在回读中已有有效值，`missingRequiredFieldIds` 按回读结果更新。OA 附带的字段内容只证明当前表单状态。

通用模板的 `NumberComponent` 主表数字字段可用于数量、天数等标量。CLI 从当前表单取得 `fieldId` 和 `componentKey`。草稿创建和续填的 `value` 使用普通十进制字符串，续填的 `expected` 提供原十进制值，原格为空时用 `null`。例如 `"9007199254740993192.020100"` 写入后，OA 回传 `"9007199254740993192.0201"` 时按同一数值核验；任意有效数字变化都使回读失败。负值和零按相同规则处理。数字字段范围、业务精度和正负限制仍由模板校验。此能力支持普通数字输入框，货币种类和金额计算由对应业务模板处理。供应方字段定义（内部参考） · 新增流程的数字示例（OA OpenDoc `276083048938733568`） · 保存表单的数字示例（OA OpenDoc `908574153818660864`）

同单续填按字段 ID、子表 ID 和行号定位。OA 提供 `rowId` 时，同时核对同一子表内物理行与行号的对应关系。只向 OA 发送调用方本次指定的主表及明细单元格。未涉及的既有单元格内容、选项和原始行标识在保存前后须一致。回执丢失或保存后发现原物理行发生变化时，沿同一执行和单号只读回查。[端到端用例](../../tests/oa-workflow-draft.test.ts) · [续填与恢复](../../tests/oa-form-fill.test.ts)

### 填写上下文

普通流程沿用全名或精确 ID。按报销业务简称准备新单时，候选取当前连接中对应业务绑定且可发起的模板。可发起列表里仅剩名称相似的范围外模板时，保持待选，OA 写入为零。明确选择范围外模板新建时返回 `OA_WORKFLOW_OUT_OF_SCOPE`。按已有单号只读回查继续核对该张单据的归属。

`oa workflow form context --workflow-id ID [--request-id ID]` 和 MCP `huaqing_oa_workflow_form_context` 共用 `oa.workflow.form.context`。新建还支持单独使用 `--workflow-name 完整名称` 或 `--keyword 关键词`。两个入口共用当前操作者的个人及团队可发起列表。唯一匹配直接返回 `mode:create`、流程和字段。零个或多个匹配返回 `mode:select`、`items`、`matchCount` 和 `truncated`；`--limit` 仅限制返回的候选数。用单号续填时仍需传明确的流程 ID。新模板或配置指定可发起模板核验时，读取 `getFormInfo` 的主表段并核对唯一启用的流程表单。续填时读取指定单号的财务流程详情，同时核对操作者、草稿状态、模板和表单。字段按该表单一次调用 `getFieldById` 取得。

每个字段返回 `fieldId`、中文 `name`、`componentKey`、表级 `required`、`subFormId` 和 `sectionName`。主表的子表 ID 为 `"-1"`。新建时，已核验的账号默认值返回 `valueSource:"account-default"` 和 `needsInput:false`，缺少已知默认值的字段仍返回 `unknown`。续填时返回可编辑草稿中 CLI 可处理的当前值，主表值来源为 `current-draft`，单选等控件使用 `{optionIds:[...]}`，待输入的空必填字段返回 `needsInput:true`。子表当前值来源为 `detail-rows`，按子表、行号和支持的字段返回 `detailRows`。OA 未提供逐字段节点权限时返回 `nodeFieldAccess:"unknown"`。`cliInput` 的 `supported` 表示该字段可作为 CLI 输入，`after-save` 表示先建草稿再写明细，`unsupported` 表示 CLI 尚无对应控件写法，`blocked` 表示当前字段或单据不可用，`unknown` 表示可编辑证据不足。专用流程可能返回 `outside-policy`。独立读取候选用 `oa workflow form options`。[实现](../../src/providers/oa/workflow-form-context.ts)

### 普通草稿明细增改

明细根据当前表单字段的子表归属和控件类型识别。明细支持实测模板的 `Text` 和 `NumberComponent`。明细、主表字段 ID 全局去重，并与现场表单元数据逐项匹配。`oa.workflow.form.fill` 除主表 `fields` 外接受 `detailRows`，至少提供一类，明细总计至多 32 个改动单元格。

每行包含 `action`、`subFormId`、正整数 `dataIndex`、`fields:[{fieldId,expected,value}]`。追加行的 `action` 为 `add`，行号取当前子表最大行号加一，空表从 1 起，原值全部为 `null`。更正行为 `update`，须附当前上下文的 `rowId`。写前核对准确的原值和物理行。差异使旧准备失效。写后独立比对目标值、原物理行及其他既有单元格。新增行可能含 OA 自动初始化的其他列。回执在 `detailReview` 标记 `manual-review`，并按受影响行列出 `otherFieldIds`，供核对未证实的联动。缓存结果沿用原执行，未读取当前列时此列表为 `null`。[明细实现](../../src/providers/oa/workflow-detail-rows.ts) · [公开入口用例](../../tests/oa-workflow-draft.test.ts)

部署方在已核实的非报销模板条目 `workflowDrafts[]` 中配置可选的 `firstSubmitNodeId`（精确十进制字符串），才会启用该模板的 `oa.workflow.draft.submit`。使用与模板绑定的流程 ID、表单 ID、只读参考单和当前操作者；请求只接收 `workflowId`、`requestId`。旧配置继续支持草稿创建和续填。差旅报销、往返居住地和出差申请的内置流程或表单 ID，以及部署方配置的专用绑定，均保留给对应业务路径。缺少专用连接配置的宿主也按相同规则拒绝通用首提。业务接待报销可通用建稿、续填和挂附件，命中其已知流程 ID 或表单 ID 时拒绝通用首提。[配置定义](../../src/runtime/config.ts) · [首提实现](../../src/providers/oa/workflow-draft-submit.ts)

草稿保存返回的 `missingRequiredFieldIds` 来自表级元数据。首提前独立验证当前草稿仍归已核实的操作者所有、可编辑，且没有提交或撤回历史。向 `batchVerifyMustField` 传入单个单号及当前操作者，检查回参 `requestId_userId` 与两个 ID、节点 ID 完全相符，且 `status=true`、`mustFieldIsEmpty=false`。指定当前节点调用 `canFlowNextNode`，显式传 `needVerifySelectFlow=1`，再读取 `getSubmitShowNodes` 的确认方式。`oa workflow draft routes` 返回当前单号、发起节点、模式及合法候选。默认流转省略 `selection`。指定流转时按 `getSelectFlowNodeInfos` 的同一普通节点和可选人员范围生成 `{kind:"node",nodeId,operatorId}`。单节点单批次自由选人时从 OA 的批次人员范围生成 `{kind:"free-choice",nodeId,operatorId,groupId,groupDetailId}`。使用者选择后按原样传给 `draft submit`。执行会再次核对候选及批次，检查范围丢失、已变化、分支会签、抄送或多批次等情形时阻止提交。收到指定单号的确认后，独立核对本单提交日志，再用 `getNodeContextInfo` 验证所选节点确为当前节点且办理人匹配。节点权限和必填（OA OpenDoc `408045912036737024`） · 是否可流转及需要选路（OA OpenDoc `408012847977594880`） · 发起节点确认与选人（OA OpenDoc `408044090949632000`）

首提需要独立确认。直接调用需稳定的幂等键；分步调用可先读取 `operations.prepare` 计划，再明确授权 `operations.apply`。执行时重新读取表单修订，在同一申请单写锁内派发 `submitRequest`，固定 `userCurrentNodeId` 并要求 OA 检查必填、要点和表单保存结果。仅在 OA 返回目标单号、相同表单值与物理行、明确的审批中或归档状态、相同操作人在发起节点的新 `SUBMIT` 日志后确认 `receipt.state=submitted`。若回执丢失，沿原执行使用 `operations.reconcile` 只读核对。不向上游发送表单补丁、流程流向或审批人覆盖。共享写锁的范围是同一本地状态库，OA 文档未给出能与其他主机的编辑共同执行的比较并交换版本条件。供应方提交接口（OA OpenDoc `840714396263784448`） · [模拟回归与恢复用例](../../tests/oa-workflow-draft.test.ts)

### 报销草稿收款补写

差旅和往返居住地的专项补写共用 `saveFormData` 草稿更新及实时回读。CLI 与 MCP 使用同一 `payments` 契约，单次接收 1–20 行已确认的收款分配。付款合计按已核实的表单金额校验。专用操作核对当前草稿修订、付款行及其他表单数据，回执仅报告状态。[差旅收款契约](expense-complete.md#差旅草稿收款信息补写) · [往返居住地续填契约](home-travel-expense.md#原单续办)

### 草稿表单链接

CLI、API 和 MCP 草稿保存回执在业务 `data` 对象的顶层返回 `formUrl`。通用草稿创建和更新、普通出差申请、两种报销草稿及现有差旅草稿的文本、行程、收款、发票专栏和完整财务保存均使用此规则。

链接使用同一 OA 连接的 `webBaseUrl`，在其路径前缀后附加 `/sp/workflow/flowpage/view/{requestId}`，单号取已确认的草稿。实时确认保存、直接执行或应用命中历史成功结果、原执行只读回查确认保存时，可返回 URL。混合材料回查只确认基础草稿时，链接用于打开这张草稿，发票专栏按实际结果报告。预览、准备及缺少网页入口的正常回执中 `formUrl` 为 `null`，未决失败回执沿用原错误结构。网页访问由 OA 登录会话和权限决定，`oaContext.uiVisibilityVerified` 仍按独立网页验收处理。[OA 连接配置](cli.md#身份与写入约束)

上述保存操作与差旅首次提交共用 `receipt`，包含 `{requestId,state,formUrl,executionId}`。`state` 取 `draft-saved` 或 `submitted`，描述经确认的操作结果。缓存回执表示历史结果，当前状态使用详情检查。未观察到成功动作时 `receipt` 为 `null`，OA 已确认但未配置网页入口时 `receipt.formUrl` 为 `null`。业务字段仍按原回执返回。

### 当前节点的可用操作

`oa workflow request actions --request-id REQUEST_ID [--node-id NODE_ID]` 调用 `GET /api/workflow/core/paService/v1/rightMenu`。按 OA 已核验的操作者和精确单号查询；指定节点时发送 `userCurrentNodeId`。从 `data.nodeMenus` 返回 `nodeId`、`menuId`、`menuKey`、`menuType`、`label`，附上存在的 `customActionId` 和 `actionType`。空列表表示这次查询没有可见按钮，跨节点或部分失败的返回按错误处理。调用不派发按钮对应的操作。供应方接口（OA OpenDoc `408011319967481856`）

### 已授权审批节点的单笔办理

审批授权位于 OA 连接的 `workflowApprovals[]`。每条包括 `workflowId`、`formId`、只读 `bindingRequestId` 以及 `nodes`。节点配置填写实际 `nodeId`，在 `request actions` 中核对标准按钮后配置对应 `approveMenuId` 或 `rejectMenuId`。按钮可分别授权。部署人员从现场节点取得实际值。宿主使用 MCP 时另行授予对应写 operation。

`oa workflow request decision-options` 接收 `workflowId`、`requestId`、`nodeId`，验证 OA 模板绑定、当前审批中状态、普通节点、唯一实际办理人及同节点标准按钮。返回 `approve[]`、`reject[]`，每项带 `targetNodeId` 和 `nodeName`。同意支持默认路由至单个普通审批节点；退回支持服务器明确返回的自由退回普通目标。客户端保留 OA 的必填、意见和流转校验。权限按钮（OA OpenDoc `408011319967481856`） · 可退回节点（OA OpenDoc `280943135339577344`）

`oa.workflow.request.approve` 和 `oa.workflow.request.reject` 接收上述三个 ID、`targetNodeId` 和用户确认的纯文本 `opinion`。用 `operations prepare` 展示单号、操作、目标和意见；确认后的 `operations apply` 占用同单并复核实时权限、目标、表单数据和既有意见记录。派发时明确使用当前身份。回执匹配后重新读取单据日志、目标当前节点和 OA 签字意见，核对意见文本、操作类型、操作者及去向。任何证据不足保留未决，使用原执行号和原输入走 `operations reconcile`。同一执行只派发一次。当前实际办理支持日志数量低于 100、原意见可精确比对的节点。可在浏览器打开 `formUrl` 核对。同意（OA OpenDoc `840714396263784448`） · 退回（OA OpenDoc `840713326833704960`） · 签字意见（OA OpenDoc `840714924662202369`）

回查按 `commentId` 关联 FNA 流程操作日志与签字意见。新日志、签字的动作类型及动作名须与用户确认的办理方式一致。同意分支核对 `SUBMIT` 与 `submit`，退回分支核对 `REJECT` 与 `reject`。固定版本文档给出了提交与撤回的签字示例，手工退回的这对枚举尚待真实办理验证。缺失值、未识别的值、不同动作或重复关联均保留未决。退回发起节点时可识别 `6 / 待提交`，同时核对实际目标节点、操作者与签字。遇到未决，请以原执行号回查。FNA 流程信息（OA OpenDoc `908325891736551425`） · 签字意见（OA OpenDoc `840714924662202369`）

### 人员和部门字段的正式名称候选

`oa workflow form candidates --kind person|department --name 正式名称` 使用已登录测试或生产应用的组织目录，返回 `match`（`none`、`unique` 或 `multiple`）及候选。人员从 `queryEmployee` 的在职人员范围读取，按完整正式名称过滤；返回人员 ID、姓名及可核实的部门 ID 和部门名称。部门从 `queryOrg` 按精确名称和 `typeList:["department"]` 查，返回启用可见部门的 ID、名称、所属单位与上级 ID。同名时由使用者明确选定正式 ID。分页不完整会报错。目标表单的控件类型、可用范围和写权限由填单操作分别核验。人员高级查询（OA OpenDoc `949490563329605633`） · 组织高级查询（OA OpenDoc `949500884241367040`）


### 我的单据和草稿检查

以下操作由当前 profile 已核验的 OA 操作者读取。列表使用 `POST /api/workflow/list/paService/v1/{接口名}`。

| CLI | operation | 接口名与范围 |
| --- | --- | --- |
| `oa workflow request list-mine` | `oa.workflow.request.list.mine` | `getMyWorkflowRequestList`，我发起的单据。供应方文档（OA OpenDoc `840713962682679297`） |
| `oa workflow request list-handled` | `oa.workflow.request.list.handled` | `getHandledWorkflowRequestList`，我已办理的单据。供应方文档（OA OpenDoc `840713812149108737`） |
| `oa workflow request list-all` | `oa.workflow.request.list.all` | `getAllWorkflowRequestList`，我参与的全部单据，范围受当前操作者权限约束。供应方文档（OA OpenDoc `840713485857423360`） |

三个列表都支持 `--workflow-id` 精确选择流程和 `--request-name` 按 OA 标题条件查询。两个条件可同时使用，命中规则由 OA 决定，筛选先于分页。`--page` 从 1 开始，最大 1000000。`--page-size` 默认 20，上限 100。每次读取一页，`items` 每项有 `requestId`、`requestName`、`workflowId`、`status:{code,label}` 和 `formUrl`。OA 提供总数时，`total` 是无损十进制字符串。无总数时为 `null`，此时短页表示已读完，满页返回 `hasMore:null`，需要下一页确认。草稿能否出现在“我发起”依赖 OA 实际可见范围。

`oa workflow request logs --request-id <单号> --page 2 --page-size 10`（`oa.workflow.request.logs`）按单号分页读取签字意见，调用 `GET /api/workflow/core/paService/v1/getRequestLog`，query 含已核验的 `userid`、`requestId` 和序列化的 `otherParams:{"pageNumber":2,"pageSize":10}`。调用方默认第 1 页、每页 10 条，每页最多 100 条。CLI 按 OA 默认每页 10 条定位原生页，然后切出调用方所需的记录，避免定制 OA 在自定义小页宽时跳过意见。结果返回 `requestId`、`page`、`pageSize`、`hasMore` 和 `items`，每项含 `id`、`stepName`、`commentType`、`commentName`、`userId`、`addTime`、`content`。每条签字意见都须属于所请求单据。短页返回 `hasMore:false`，满页返回 `null`。原有 `request get --include-logs` 仍返回详情附带的操作日志，使用该接口自己的 `logType` 和 `operateDatetime` 等字段。两种日志来自不同的 OA 接口。供应方签字意见文档（OA OpenDoc `840714924662202369`） · 授权环境只读核对（内部验收记录）

`oa workflow draft inspect`（`oa.workflow.draft.inspect`）以用户选定的 `requestId` 只读核对归属、表单及 `continuation`，默认返回 `requestId`、`draftAssessment` 和 `formUrl`。已配置的参考单标为 `blocked`，无法核实归属、模板及草稿状态时返回 `draftAssessment:null`。实际写入时仍校验模板范围、字段和最新状态。

首次建单回执丢失且执行台账没有单号时，可在相同命令的 JSON 输入中增加 `expected:{workflowId,formId,fields:[{fieldId,value}]}`，按最初填写的主表文本、日期或数字核对候选。CLI 再读实时字段定义，返回 `candidateCheck.status`。全部匹配为 `facts-match`，模板或已知字段值不同为 `facts-differ`，归属、状态或字段类型证据不足为 `unverified`。候选比较只回传结论，`executionLinked` 恒为 `false`。即使同一张单所有字段都匹配，也可能有相同内容的另一次创建，原未决执行需保留。定位与保存窗口契约（内部验收记录）

`oa workflow draft list`（`oa.workflow.draft.list`）从当前 profile、应用和操作者的本地执行台账读取最近 20 个已获知的创建单号。仅回传 `source:"local-executions"` 和候选单号，用户选定后通过 `draft.inspect` 取得实时状态。旧验收已观察到 OA“我发起”列表未返回仍可按单号回读的草稿。OA 网页建单或创建响应丢失且台账没有单号时，需要用户从 OA 确认目标。 既有 OA 可见性记录（内部验收记录）

### 普通出差申请草稿

`oa workflow travel-application draft` 对应 `oa.workflow.travel.application.draft`。启用时在目标 OA 连接配置 `travelApplication`，含 `workflowId:"1252645225185501195"`、`formId:"1252645220705984513"` 和该连接下经部署方核实且操作者有权读取的 `bindingRequestId`。这些 ID 均为十进制字符串。参考单只用于校验流程与表单关系。携程、产研院和差旅报销有各自模板。

输入为 `applicantName`、`applyDate`、`reason` 和 `entries`。每行需要 `startDate`、`endDate`、`headcount`、`destination`。日期采用 `YYYY-MM-DD`，行程按日期排序且互不重叠。出差天数由各行自然日（含起止日）相加。目的城市从现有 OA 城市目录精确匹配，可选 `itinerary` 记录行程和出发地。申请人与当前配置的已核验 OA 操作者须一致，申请部门和单位由 OA 组织接口取得。主表和行程均可按 OA 正式姓名填写 `companions`。经授权的支持 PDF 使用 `materials:[{path,sha256?}]`，MCP 调用时文件须位于宿主已配置的材料根。

给已有草稿补附件时，用 `oa workflow form context` 传流程 ID 和原单号，读取主表「附件」的原值。当前操作者须是该草稿的属主，且 OA 须确认该单仍可编辑。草稿的流程和表单须与已核验的 `travelApplication` 绑定完全匹配。主表字段 `1252645762056413186` 必须仍为可写的 `FileComponent`，且数据键为 `fj`。复用已获准上传的 `fileId`，通过 `oa workflow form fill` 向原单追加附件。按[通用附件规则](#通用草稿字段回读与首次提交边界)传原值和完整附件集合，保存后核对同一单号和 `verifiedMainFieldIds`，回执未决时按原执行只读回查。

| 用途 | OA 接口 |
| --- | --- |
| 绑定与保存回读 | GET `/api/fna/workflow/core/paService/v1/getWorkflowRequest`，按参考单或本次回执 ID 读取 |
| 实时字段 | GET `/workflow/v2/getFieldById`，按精确表单 ID 校验字段类型及归属 |
| 创建草稿 | POST `/api/workflow/core/paService/v1/doCreateRequest`，固定 `isnextflow:0`、`isNewFormData:true`、`isVerifyPer:1`，单次保存 `formData` 并要求 OA 核验发起权限 |
| 已有草稿追加附件 | POST `/api/workflow/core/paService/v1/saveFormData`，按原单号仅保存本次指定的附件字段，使用文件 ID 和当前字段值核验 |

主表的人员、组织和明细目的城市使用 `dataOptions`。文本、日期及天数使用 `content`。明细子表 `1252645762056413187` 每行字段共用从 `1` 起的 `dataIndex`。返回 `draftSaved`、`requestId`、`formUrl`、`readback`、`execution`、`dryRun` 和 `oaContext`，草稿状态及已写值验证通过后才返回 `readback:live`。确认、幂等、未决回查沿用上节契约。 供应方新增流程 v1（OA OpenDoc `840714220321120257`）

部署前可用 `oa workflow form info --workflow-id 1252645225185501195` 核对流程关联的主表与明细表。以当前部署配置完成该项只读核对。 供应方流程关联表单文档（OA OpenDoc `370433517147914240`）

## 供应方 OpenAPI 只读补充

接口依据为 `a_kxy/interface` 中的 OA 文档。路径相对于 profile 的 OA OpenAPI 地址。认证、待办列表及按表单 ID 查字段沿用现有命令。文档中的 core 流程详情使用独立 operation，`oa workflow +detail` 沿用已验证的 FNA 接口及原输出。

| CLI | operation | 路径及行为 |
| --- | --- | --- |
| `oa workflow todo-count` | `oa.workflow.todo.count` | POST `/api/workflow/list/paService/v1/getToDoWorkflowRequestCount`，返回无损十进制 `count`。可传 `mergeShow`、`disturbDataType`，并按 `workflowId`、`requestName`、`requestIds` 筛选。数量来自服务端。 |
| `oa workflow request get` | `oa.workflow.request.get` | GET `/api/workflow/core/paService/v1/getWorkflowRequest`，核对返回单号并读取状态及表单。`includeLogs:true` 时返回当前单据的签字意见，`logLimit` 默认为 50，上限 100。默认省略签字意见。 |
| `oa workflow form info` | `oa.workflow.form.info` | POST `/api/workflow/pathdef/openapi/getFormInfo`，按精确 `workflowId` 获取关联主表、明细表和字段。业务 ID 按文档 JSON 示例作为字符串，传输层在请求体注入令牌。默认请求四段。提供 `need*Info` 开关时只请求设为 `true` 的段，其余段返回 `null`。适用于文档所述内部或 EB 表单。 |
| `oa file info` | `oa.file.info` | POST `/api/file/v2/common/file/queryFileInfo`，传明确的 `fileIds` 及可选 `module`。操作者和租户由当前连接固定，远程用户授权校验保持开启。输出区分返回的元数据和未返回的 ID。 |
| `oa file download` | `oa.file.download` | GET `/api/file/v2/common/download/{fileId}`，下载指定附件至显式绝对 `targetPath`。大小有上限，目标文件独占发布，返回实际字节数和 SHA-256。通过 MCP 调用时，目标必须位于宿主用 `--download-root` 授权的现有目录内。 |

除关联表单接口外，表中新增操作沿用 query 令牌。所有 OA 请求使用当前应用会话和已核验操作者。服务端拒绝、响应不一致或未完成下载均返回错误。草稿写入仍执行原绑定和授权校验。

泛微 OpenDoc 的文件下载接口返回原文件流，通过 `fileId` 定位附件。 文件下载（OA OpenDoc `220354754872606720`）

### 审批数据附件与文件预览

按主表查单用 `oa workflow approval-data list --form-id FORM_ID`。对应操作 `oa.workflow.approval.data.list` 调用 GET `/workflow/v2/getAllById`，按当前操作者及 `id=formId`、`pageNo`、`pageSize` 查一页。页码从 1 起，每页 1–200 条，默认 20 条。核对分页回显后从 `requests[].id` 取得各项的 `approvalDataId`，同时返回名称、删除标记及 `nextPage`。将选中项的审批数据 ID 传入下列详情接口。

OA 对无附件字段可返回 `{}` 占位。同一字段有多个附件时，现场返回值为以逗号紧接绝对 URL 的字符串，CLI 将每个链接分别校验。`fileDownloadUrls` 按字段提供第一条链接，多附件字段的完整有序数组在 `multipleFileDownloadUrls` 中。

| CLI | operation | 路径及行为 |
| --- | --- | --- |
| `oa workflow approval-data get` | `oa.workflow.approval.data.get` | GET `/workflow/v2/getInfoByID`。query 使用 `id=approvalDataId`。核对 `flowRequest.id`，输出审批详情与 `fileDownloadUrls`，该字段来自供应方响应中的 `fileDownload_Urls`。 |
| `oa workflow approval-data batch-get` | `oa.workflow.approval.data.batch.get` | POST `/workflow/v2/queryFlowInfoByFlowIds`。query 以逗号分隔传 `flowIds`，输入 1–10 个互异 `approvalDataIds`。输出按输入顺序排列的 `items` 和未返回的 `missingApprovalDataIds`。 |
| `oa file preview` | `oa.file.preview` | POST `/api/file/online/getFilePreviewUrl`。JSON 发送精确 Long 数值 `fileId` 与 `plugType`，支持 `WPS_MIDDLE_STATION_GENERIC`、`YOZO_FCS`。输出文件 ID、插件类型与 `previewUrl`。预览能力由目标 OA 的插件配置提供。 |

三个接口的 `access_token` 和 `userid` 均由 CLI 放入 query。输入 ID 使用十进制字符串，保留完整精度。审批数据 ID 与流程定义 ID、表单 ID 属于不同字段。查询批量详情时逐项核对 `flowRequest.id`，重复或不在输入中的 ID 会返回错误。`formDataId` 来自 `formData.id`。`dataDetails` 中的 JSON 数值以字符串保留原始精度。OA 省略附件链接时，`fileDownloadUrls` 为空对象。

OA 返回的预览及下载链接可能附带服务端签名。CLI 保留链接原值并只返回合规的 HTTP(S) 地址，阻止 OA 应用令牌回显。将链接视为限权资料，只交付给本次获准用户。拿到明确的 `fileId` 并需要落盘时，使用 `oa file download`。

泛微 OpenDoc 审批数据 ID 来源（OA OpenDoc `840693948093136896`） · 单条审批数据（OA OpenDoc `840693883516755968`） · 批量审批数据（OA OpenDoc `840712785760100353`） · 文件预览地址（OA OpenDoc `383093188614684672`）。

## 独立上传操作

| 命令 | 操作 ID | 输入与回执 |
| --- | --- | --- |
| `oa file upload` | `oa.file.upload` | 一份绝对路径的 PDF、`.docx` 或 `.doc`，可提供 `sha256`。使用 `/api/file/v2/common/upload`，应用令牌在 query，`userid`、`module=document`、名称与文件在 multipart，`tenantKey` 在请求头。校验文件结构并上传原件字节，返回附件 `fileId`。 |
| `oa invoice upload` | `oa.invoice.upload` | `{kind:"invoice",path,sha256}`，上传一份 PDF 或 OFD 发票原件。使用 `/api/inc/file/v1/uploadFileSpilit`，应用令牌、`userid`、`ocr=1` 与文件在 multipart，`tenantKey` 在请求头。返回发票原件的 `fileId` 回执。 |
| `oa invoice recognize` | `oa.invoice.recognize` | `{path,sha256?}`，上传一份 PDF 或 OFD 发票原件，并把同一回执交给 `POST /api/inc/biz/v1/ocr`。使用 `is_save=1,is_sync=1,operate_type=0,flag=13` 请求个人票面识别，可能消耗 OA 识别额度。 |

两条上传命令使用配置好的 OA 应用会话。调用前分别核验同一连接中绑定的 OA 操作者，`userid` 取 `queryEmployee.id`。OA 人员的 `user_id`、A 端账号标识和报销人分别属于不同字段。xasp 的网关身份到 OA 人员的绑定发生在调用前，上传请求只接收核验后的 OA 人员 ID。xasp 发票 CLI（xasp `apps/cli/src/oa_cli/invoice.py:64`） · xasp 发票 SDK（xasp `packages/sdk/src/oa_sdk/api/invoice/service.py:53`） · xasp 身份绑定（xasp `docs/reference/oa-mcp.md:11`）

普通附件上传使用文件的对应 MIME 类型。供应方示例包含 `.docx`。 泛微普通附件上传（OA OpenDoc `840720770038071297`）

上传支持确认、幂等和账本回查。回执说明上传端点已确认 `fileId`，丢回执按未决处理。单独上传后的发票 `fileId` 仍需经过票据保存才有票据实体 `infoId`。当前完整报销使用 [单票保存契约](invoice-save.md) 接续发票原件与服务端识别结果，然后通过专栏操作关联草稿。

识别使用同一应用和已核验的 OA 操作者，无需报销单或模板绑定。OFD 原件以 `application/ofd` 上传，OCR 请求使用经核对的 `fileTypeStr:"ofd"`。泛微网页的 `/api/inc/ocr` 属于业票通用户会话，华清 CLI 使用上表的版本化应用接口。直接运行需明确确认和稳定任务键。首次成功返回 `fileId`、原件 `sha256`、`facts:{number,date,buyer,totalAmount}` 和 `invoiceSaved:false`，核对单张成功回执并保留金额两位精度。预览 ID、上传中的 `ocrMap` 和完整上游正文留在调用内部。账本只保留执行及文件回执，重用原任务键或回查返回 `facts:null`，无需再次发送原件或识别请求。调用方须保留首次成功输出。超时、业务拒绝或响应歧义保持原执行未决并保留已取得的文件回执。识别结果可供报销 Workflow 核对票面，票夹保存与发票专栏关联仍分别执行。

## 当前首个模板与历史候选

用户在 2026-11-07 明确办理实际差旅报销并通过新华清 CLI 推进 M3，首个模板相应改为**差旅费报销**。源码候选 workflowId=`1279393955010846720`；目标实例的只读回查实际绑定 workflowId=`1302769933046546435`、formId=`1253299138274254854`，并取得 49 项字段元数据。dev.13 已实现普通 PDF 附件的不完整材料草稿及执行恢复接口，生产上传、创建与回查尚待验收，完整费用政策、OCR 和正式提交仍未完成。详细证据与边界见 [差旅契约](travel-expense.md)。旧候选不并行实现，源码 ID 和合成 fixture 不赋予 verifiedForWrite。

以下保留 M0 提取的往返居住地模板作为历史来源记录，其字段与 `hj=je+qtje` 公式不适用于当前差旅模板。

### 历史：往返居住地费用报销

M0 曾采用 xasp `oa home-travel check/draft` 对应的**往返居住地费用报销**作为源码基线。历史候选 `workflowId=1290510326722355255`、`formId=1253331513746121491`、`module=workflow`。它未取得目标写入核验，不能向当前差旅任务派发。不同环境的标识从已核验连接配置取得，样例模板 ID 不作为无条件默认值。

| 子步骤 | 线协议、关键字段 | 回查及效果 |
| --- | --- | --- |
| 申请人、部门和单位 | `GET /user/v3/get`，query `userid` 与 `access_token`；需要组织选项时 `POST /api/hrm/restful/queryOrg`，body `ids`、`containExtend`、`loadAllChilds`、`current`、`pageSize` | `user.department` 定位部门，查组织得到 `subcompanyid`，再取单位信息。始终核对已配置的操作者；`read`。M3 验证目标部署是否保留这些端点及字段 |
| 普通附件 | `POST /api/file/v2/common/upload`，query `access_token`，multipart `module=document`、`name`、`userid`、`file`；有 `tenantKey` 时作为 header | `data.fileid/name/extName` 归一成文件 ID、名称、扩展名；`upload` |
| 发票上传 | `POST /api/inc/file/v1/uploadFileSpilit`，multipart `access_token`、`userid`、`ocr=1`、`file`，header `tenantKey` | `data.id` 或可验证的 `data.ids`、`fileType`、`ocrMap`；空 ID 停止；`upload` |
| 保存型 OCR | `POST /api/inc/biz/v1/ocr`，JSON `access_token`、`userid`、`image_index`、`fileTypeStr`、`ocrMap`、`operate_type=0`、`is_save=0`、`flag`，header `tenantKey` | 验证 `data.infos[].ret` 与 `info.id`；金额、日期、买方来自结构化结果。`is_save=0` 会保存，属 `create`；`flag` 从已核验业务配置取得 |
| 创建完整草稿 | `POST /api/workflow/core/paService/v1/doCreateRequest`，query `access_token`，JSON `userid`、字符串 `workflowId`、`isnextflow=0`、`isNewFormData=true`、`formData` | `message.requestId`，随后只读详情回查。该调用已携带完整表单，不重复保存以免追加重复行；`create` |
| 修订既有草稿 | `POST /api/workflow/core/paService/v1/saveRequest`，query `access_token`，JSON `userid`、`requestId`、`isNewFormData`、`formData` | 只在已确认的目标草稿及修订范围内调用，字段版本、既有物理行和写后回查是 M3 门槛；`update` |
| 提交 | `POST /api/workflow/core/paService/v1/submitRequest`，query `access_token`，JSON `userid`、`requestId`、可选 `remark` | 单独授权，回查同一申请单及实际状态。响应成功但回查失败不能重发；`submit` |

模板字典完整列在 fixture。主表无 `dataIndex`，子表内以同一正整数 `dataIndex` 绑定一条逻辑行。人员、部门、单位、城市、发票和附件用 `dataOptions` 数组。城市 `optionId` 与完整 `content` 必须来自同一选项。xasp 当前通过本地城市目录解析，华清需用目标已核验的选项输入或目录处理，不提前开放城市业务命令。普通附件指向文件 ID，发票字段 `scfp` 指向 OCR 返回的发票信息 ID。文本、日期和金额用 `content`。申请日期 `YYYY-MM-DD`，模板出发/到达用 `YYYY-MM-DD HH`。金额用十进制定点计算并按已核验的两位小数规则编码，满足 `hj=je+qtje`、`bxze=sum(hj)`、发票 `fpje/sbje` 和付款 `fkje` 对应关系。操作者、申请人与被报销人分别建模，材料与 OCR 不改变操作者。目标系统对表单强制/可选项及草稿可保存状态的实际判断需重新验证。

回查比较同一对象、表单标识、关键字段、option ID、子表逻辑与物理行、总额及状态。上传、保存型 OCR、建草稿、修订和提交均应先记录步骤再发送。已发送但结果未知时保留已知的附件或申请单 ID，仅回查，不因当前请求缺 ID 就新建。源码示例中的状态 `6` 和 `1` 仅作为样例；真实目标应用对应的状态及允许迁移由 M3.1/M3.5 记录。

表单字段（xasp `skill/oa/oa-home-travel-expense/references/schema.md`） 编码与闭环规则（xasp `skill/oa/oa-home-travel-expense/references/form-data.md`） 上传和 OCR（xasp `packages/sdk/src/oa_sdk/api/invoice/service.py:54`） 草稿写入和回查（xasp `apps/cli/src/oa_cli/draft_flow.py:96`）

## 外部验收边界

- **E1 / M2.5**。已获准的共享生产应用完成真实登录及单操作者读取链，详见里程碑及真实 OA 报告；不能据此推定跨机器轮换、第二操作者权限或业务写入已通过。xasp 的 `.env.example` 与 SDK 环境文件仍只作为来源参考。
- **E2 / M2.2–M2.5**。从 OA 侧提供两个可测试操作者及相互不可访问资源，验证应用能否被服务端约束、profile 错配拒绝、跨进程及跨机器 token 轮换。若同一广域凭据可跨人员，则受控运行条件是交付限制。
- **E3 / M3.1–M3.5**。目标环境字段和流程绑定已有只读证据；本轮用户要求先保存不完整材料草稿，生产写入结果仍需单独验收。完整费用事实、OCR `flag`、附件/发票策略、精度及正式提交状态继续按 M3 核实，不把草稿实现或已获授权当作完整报销验收。
- **E4/E5 / M5**。QCC 可用服务/工具/费用及 A 端测试会话/知识库 ACL 均待独立确认；OA fixture 不代表任一外部系统契约。基金同理留待 E6/M7。

### M3 发票只读来源补充

query/inspect 采用 xasp eaf64280a69e0f1889c44cb52d077faf045d7152，而非缺失这两个SDK方法的当前分支。版本化路径、字符串操作者、连接tenantKey及严格分页/逐项成功回执见 [票据读取契约](invoice-read.md)。tenantKey内部请求字段仅允许该两个POST+JSON路径，等待凭据前已快照；没有任意header或业务参数覆盖入口。生产空结果的 `{total:0}` 可据明确零总数归一空页，不把其他失败解释为空。
