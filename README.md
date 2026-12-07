# OA MCP Server

OA MCP Server 是独立部署的 OA 服务。`fanwei-cli` 仓库交付两个 CLI。`huaqing-cli` 提供 A 端和企查查能力，`oa-cli` 负责调用本服务的鉴权工具。Agent 宿主直接连接本服务的 `/mcp` 来执行 OA 业务。本服务负责应用会话、操作者核验、业务校验与执行账本。

**MCP 侧使用 SDK，OA 侧直连 HTTP API。** `src/service/http.ts` 使用 `@modelcontextprotocol/server@2.4.0` 提供 Streamable HTTP。`src/providers/oa/transport.ts` 使用 Node.js `fetch` 调用 OA 原生接口，统一处理请求格式、超时和上游错误。鉴权和业务都在服务端访问 OA API。

## 目录结构

```text
oa-mcpServer/
├── src/
│   ├── service/             # 独立服务的启动、HTTP 接入、授权和材料传输
│   ├── mcp-server/          # 复用的 MCP 工具适配器和旧 stdio 回归入口
│   ├── catalog/             # operation 注册表、输入输出契约和旧 raw 映射
│   ├── runtime/             # 执行分发、配置、凭据、SQLite、写入恢复和迁移
│   ├── providers/oa/       # 直连 OA 的协议和通用业务实现
│   ├── compat/oa-expense/   # 沿用既有契约的报销业务实现
│   ├── skills/              # Skill 清单读取、校验和导出模块
│   └── cli.ts               # 旧调用方式的源码回归入口
├── skills/                   # Agent 可加载的任务指南及参考资料
├── scripts/                  # 源码仓库使用的检查、打包校验和 Harness 验收入口
├── tests/                    # 单元、协议、服务集成和迁移回归测试
├── examples/                 # 源码回归使用的 Node.js 和 shell 进程示例
├── ci/                       # 独立 Linux CI 入口和运行说明
├── docs/                     # 接口契约、状态维护文档及既有接入参考
├── Dockerfile                # 构建并以非 root 用户运行独立服务
├── package.json              # 依赖、构建命令和 npm 制品文件清单
├── package-lock.json         # 锁定依赖，打包时生成 npm-shrinkwrap.json
└── tsconfig*.json            # 类型检查及从 src/ 到 dist/ 的构建配置
```

### 源码职责

| 位置 | 负责什么 |
| --- | --- |
| `src/service/main.ts`、`config.ts` | 读取部署配置，加载 OA core profile，绑定各 MCP 客户端的权限、OA 连接和操作者，再启动服务 |
| `src/service/http.ts` | 处理 `/mcp`、`/materials` 和 `/healthz`，对 MCP 和材料请求执行 Bearer 权限检查并注册 `tools/list` 和 `tools/call` |
| `src/service/auth-tools.ts`、`materials.ts` | 前者实现鉴权工具及凭据绑定，后者管理私有材料存储、材料 ID 转换和文件收发 |
| `src/mcp-server/operations.ts` | 将 operation 投影成 MCP 工具，生成 schema，按调用方授权筛选，调用执行器并封装 MCP 结果 |
| `src/catalog/operations.ts`、`raw.ts` | 定义业务 ID、参数、结果和读写属性，记录旧 OA raw 请求到已登记 operation 的映射 |
| `src/runtime/execute.ts`、`envelope.ts`、`errors.ts` | 按 operation 校验输入并分发到处理器，统一输出和错误格式 |
| `src/runtime/state.ts`、`credentials.ts`、`write-execution.ts` | 维护 SQLite 状态、加密凭据和写入账本，记录幂等键、步骤回执及恢复所需信息 |
| `src/runtime/import-legacy-oa-ledger.ts`、`state-maintenance.ts` | 为运维提供旧账本导入、状态检查和迁移相关操作。导入入口以编译后的 JavaScript 随制品交付 |
| `src/providers/oa/auth.ts`、`session.ts`、`identity.ts`、`person.ts`、`transport.ts` | 取得和刷新应用会话，核验已批准的 OA 人员身份，向上游发送 HTTP 请求 |
| `src/providers/oa/workflow*.ts`、`form.ts`、`file-*.ts`、`invoice*.ts`、`organization.ts` | 实现流程、表单、附件、发票和组织等通用 OA 能力。城市查询所用的数据在该模块的 `assets/` |
| `src/compat/oa-expense/` | 实现差旅和往返居住地报销的既有业务契约，包含票据校验与关联、行程和付款等编排。`registry.ts` 把 operation 与处理器接入现有目录和执行器 |
| `src/skills/bundle.ts` | 读取 `skills/manifest.json`，检查依赖和引用，支持 Skill 清单和导出 |
| `src/cli.ts`、`src/mcp-server/server.ts` | 保留旧进程和 stdio 接入的回归覆盖。独立服务从 `src/service/main.ts` 启动，npm 服务制品和容器均排除这两个旧入口 |

### 为什么有 `skills/`

OA 业务 Skill 与其调用的工具版本一起维护。`skills/manifest.json` 登记共享指南 `huaqing-shared`、鉴权、人员、文件、发票、通用流程，以及差旅和往返居住地两套报销指南。各 `SKILL.md` 及其 `references/` 告诉 Agent 根据任务选什么工具、先查哪些信息，以及写入结果不确定时如何回查。

npm 服务制品和镜像都包含 Skill 文件，以便宿主按需加载匹配版本。服务进程通过 `/mcp` 发布工具，宿主自行配置 Skill 的加载。参数校验、权限、确认条件和幂等仍由 `src/` 中的执行路径负责，宿主实际可调用的工具和参数始终以该客户端的 `tools/list` 为准。

### 为什么 `scripts/` 放在 `src/` 之外

`src/` 由 TypeScript 编译到 `dist/`，包含服务实现、共享执行模块和随安装交付的账本维护入口。`scripts/` 在开发或验收阶段从源码仓库运行。服务启动和处理请求都不调用这个目录，npm 服务制品和容器运行镜像也都不包含它。

| 脚本 | 使用时机 |
| --- | --- |
| `catalog.ts`、`check-boundaries.ts`、`skills-check.ts` | 生成或核对命令目录，检查模块边界和 Skill 引用 |
| `oa-service-package-smoke.mjs` | 检查 OA 服务 npm 归档是否包含运行所需文件及约定的交付内容 |
| `harness-m8-candidate.mjs`、`harness-dsh-m8.mjs`、`harness-oa-fixture.mjs` | 固定待验收的 CLI 和服务制品及其摘要，运行 DeepSeek Harness 的远程 MCP 验证，提供本机合成 OA 上游 |
| `harness-dsh-run.mjs`、`harness-claude-run.mjs`、`harness-codex-run.mjs` | 运行既有宿主回归 |
| `skills-installed-smoke.mjs`、`mcp-installed-smoke.mjs`、`package-smoke.ts`、`agentos-contract-review-tools.py` | 维护既有 Skill、stdio 和包的验证，以及 AgentOS 契约核查 |

`npm run check` 执行仓库的类型检查、边界检查、目录与 Skill 校验以及测试。`ci/check.sh` 在独立 Linux x64 执行器上运行检查、打包和服务归档校验。DeepSeek Harness 的候选验收与真实 OA 联调分别留证。[Linux CI 说明](ci/README.md)

## 调用链

```mermaid
flowchart LR
    CLI["oa-cli auth"] --> MCP["/mcp · service/http.ts"]
    Agent["Agent 宿主"] --> MCP
    Agent <-->|"材料字节与 materialId"| M["/materials · service/materials.ts"]
    MCP -->|"oa_auth_*"| Auth["service/auth-tools.ts"]
    MCP -->|"huaqing_*"| Exec["mcp-server/operations.ts → runtime/execute.ts"]
    Exec -->|"写入与恢复"| Ledger["runtime/write-execution.ts → SQLite 执行账本"]
    Exec --> Provider["providers/oa 与 compat/oa-expense"]
    Auth --> Session["OA 会话、应用凭据和操作者校验"]
    Provider --> Session
    Provider --> OA["transport.ts → OA HTTP API"]
    Session --> OA
```

### 鉴权

1. 维护者执行 `oa-cli auth login`。CLI 使用管理 Bearer 连接 `/mcp`，调用 `oa_auth_login`，传入 `input.connection`、`input.operatorId`、`input.appKey` 和 `input.appSecret`。
2. `service/http.ts` 核对 Bearer 的 `manageAuth` 权限。`service/auth-tools.ts` 检查连接 ID 和操作者是否与该 Bearer 对应的部署配置一致。
3. `providers/oa/session.ts` 编排登录，`auth.ts` 经 `transport.ts` 调用 OA 的 `/oauth2/authorize` 和 `/oauth2/access_token`。`identity.ts` 通过 OA 人员查询核验配置中的精确人员 ID。核验后服务才发布凭据绑定。
4. 应用凭据和会话秘密留在服务端加密存储，SQLite 记录会话及绑定状态。`oa_auth_status` 查会话状态，`oa_auth_refresh` 由服务调用 OA 的 `/oauth2/refresh_token`，`oa_auth_logout` 解除会话和凭据绑定。[旧 OA 鉴权与工具对照](docs/contracts/oa-mcp-migration.md)

### 业务查询

以审批待办为例。Agent 使用业务 Bearer 调用 `tools/list`，获得 `huaqing_oa_workflow_todo` 及其 schema，再以 `tools/call` 传入 `{"input":{"page":1,"pageSize":1}}`。

```text
/mcp → service/http.ts → mcp-server/operations.ts
     → runtime/execute.ts，执行 oa.workflow.todo
     → providers/oa/workflow.ts，复用 OA 会话并核验操作者
     → providers/oa/transport.ts
     → POST /api/workflow/list/paService/v1/getToDoWorkflowRequestList
```

执行器按目录契约校验参数和结果。待办列表和分页信息出现在结果的 `structuredContent.data` 中，调用状态通过 MCP 工具结果返回。服务以固定的 OA 操作者执行查询。 [OA 业务契约](docs/contracts/oa.md)

### 材料上传和附件下载

- **上传。** 客户端使用与业务调用相同的 Bearer 向 `POST /materials` 发送原始字节，附带 `Content-Length`、经 URL 编码的 `X-OA-Filename` 及小写十六进制 `X-OA-SHA256`。服务核对并暂存文件，返回 `materialId`。涉及材料的工具按其 schema 接收 `materialId` 或 `materialIds`，`service/materials.ts` 解析为服务端私有文件。普通附件上传由 `providers/oa/file-upload.ts` 调用 OA 并返回 OA `fileId`，后续表单引用该 `fileId`。
- **下载。** 调用 `huaqing_oa_file_download` 后，`providers/oa/file-read.ts` 从 OA 取回附件，服务生成新的 `materialId`。客户端用同一 Bearer 请求 `GET /materials/<id>`，按返回的 SHA-256 核对原件。
- 材料按 MCP 客户端凭据和对应 profile 隔离，有效期六小时。每个客户端可暂存最多 64 件，超限时优先回收过期材料。上传到 `/materials` 的收据只表示原件已暂存，OA 附件关联以业务工具回执为准。

### 写入与回查

1. 服务按 `allowWrite` 和 `tools` 检查写入授权。对直接写入工具按 schema 提供 `execution.confirm: true` 和稳定的 `execution.idempotencyKey`。`runtime/write-execution.ts` 使用 `state.ts` 登记执行及各步骤回执，再由通用 OA 或报销处理器派发。同键同输入依据原执行记录处理。
2. 派发结果不确定时持原 `executionId` 调用 `huaqing_operations_status` 读取台账。需要受支持的上游回读时调用 `huaqing_operations_reconcile`，由原 operation 的恢复逻辑核对 OA 记录。回查不会重派发原写入。
3. 如需给维护者单独授权历史回查，在 `tools` 中登记 `operations.status` 或 `operations.reconcile`，在 `recoveryOperations` 中指定允许回查的底层 operation。材料过期后仍能按授权读取原回执。原字节或身份无法核实时，用原执行 ID 查回执，再核对对应 OA 对象。[状态维护与旧账本迁移](docs/state-maintenance.md)

## 构建和部署

源码构建要求 Node.js 24.19 或更高的 24.x 版本。使用仓库锁文件和独立部署配置启动。

```sh
npm ci
npm run build
node dist/service/main.js /absolute/path/to/service.json
```

`service.json` 配置服务进程及客户端授权。以下示例用两个彼此独立的高熵 Bearer。配置中填写各自的 SHA-256 小写十六进制摘要。`masterKeyFile` 指向独立的加密存储主密钥文件，内容为 32 字节随机密钥的 Base64 编码。`stateHome` 指向服务用户拥有的私有持久目录。

```json
{
  "coreConfig": "/run/oa/core.json",
  "stateHome": "/var/lib/oa",
  "masterKeyFile": "/run/secrets/oa-master-key",
  "listenHost": "127.0.0.1",
  "listenPort": 8080,
  "timeoutMs": 30000,
  "principals": [
    {
      "profile": "local",
      "tokenSha256": "<管理 Bearer 的 64 位十六进制摘要>",
      "manageAuth": true,
      "tools": [],
      "allowWrite": false
    },
    {
      "profile": "local",
      "tokenSha256": "<业务 Bearer 的 64 位十六进制摘要>",
      "manageAuth": false,
      "tools": ["oa.workflow.todo", "oa.workflow.detail"],
      "allowWrite": false
    }
  ]
}
```

`coreConfig` 中的 `profiles.local.connections.oa` 指向 `connections` 内部署批准的 OA 连接。为该连接填写 OA 地址、租户、企业标识和精确的十进制字符串 `operatorId`。应用凭据引用使用 `appKeyRef: "env:M8_OA_APP_KEY"` 和 `appSecretRef: "env:M8_OA_APP_SECRET"`，服务从鉴权工具录入的加密凭据解析这两项。替换应用时，先对原绑定退出登录，再用新凭据登录。

可在回环地址监听并通过可信 HTTPS 入口代理。直接监听非回环地址时，在 `tls.certificate` 和 `tls.privateKey` 中填写证书和私钥文件的绝对路径。携带 `Origin` 的请求须命中 `allowedOrigins`。`GET /healthz` 检查服务进程存活，验证 OA 接入时使用获准的业务 Bearer 查询待办。

容器构建通过 `--build-arg NODE_IMAGE=...` 指定固定摘要的 Node 24.19 Linux 镜像。为非 root 的 `node` 用户挂载配置、密钥和持久状态目录。服务将 SQLite 台账写入 `stateHome/state.sqlite3`，加密凭据和临时材料分别写入 `stateHome/credentials/` 和 `stateHome/materials/`。切换实例时，确保旧服务与新服务对同一 OA 应用会话的写入时段不重叠。 [迁移和回退步骤](docs/state-maintenance.md)
