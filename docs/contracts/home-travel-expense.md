# 往返居住地费用报销：独立模板与草稿契约

往返居住地报销采用独立 `homeTravelExpense` 模板。创建、读取、发票入库验真与关联、财务及收款续填均以同一张待提交草稿为目标。CLI 与 MCP 共用 operation 和执行台账。实际验收证据见[里程碑](../development-milestones.md)。

## 原单续办

创建差旅或往返居住地草稿的实时回读若包含完整可编辑表单，回执直接给出同一时点的 `revision` 和已核实人员行的 `travelRowIndices`。差旅组合挂票取挂票后的版本。后续可用它们续填同一张草稿，写操作会检查真实现状。缓存、预览或缺少完整快照时分别返回 `null` 和 `[]`，需要续填时再读取原单。

在 `oa.expense.inspect`、`oa.expense.invoice.preflight/save/verify/link` 的业务输入中指定 `expenseType:"home-travel"`。读取草稿取得当前修订 `revision`。票据使用当前连接和操作者的票夹保存及验真协议，专栏按 home 表单的六个字段绑定，`fpje` 为票面、`sbje` 为已确认实报。可先挂票再补实报。重复票、验真或用量状态不明时保留原执行，按票回查。[入库协议](invoice-save.md) · [专栏验收](invoice-link.md)

`oa.expense.home.fill`（CLI `oa expense home-travel fill`）接收 `targetRequestId`、`expectedRevision` 及需更新的字段。行程按原行号续填，组织来自当前申请人。资金有两种来源。已核实符合旧 OA 标准的无住宿铁路或航空行程使用已挂正票及明确归属的费用票，按分计算交通额、附加费、行合计与报销总额。另有经确认的类别和金额时，可按分项及逐票实报提供整单核算依据。保留批准低额和明确的零实报。通行费、住宿费以实际归类和金额办理。执行期间检查当前版本、可编辑状态及未触字段，返回原单链接、最新修订和逐项缺口。此操作只保存草稿。[输入与字段示例](../../skills/oa-workflow-commuting-expense-reimbursement/references/home-travel.md)

`payments` 接收 1–20 行本次私密确认的 `{payee,bank,account,amount}`。单行付款额为正的两位小数字符串，合计须匹配同次保存核实的 `finance` 报销总额，或本单已有的、与行程金额闭合的报销总额。数组按顺序对应已有收款行，再补齐需要新增的行。旧版 `payment` 单行、指定归档单 `sourceRequestId`、显式查历史 `paymentFromHistory:true` 仍按同一被报销人的账户办理。`payments` 和这三种来源每次只选一种。发现已有收款值不符时保留原值并停止写入。回执公开填写结果和缺项，账户明文使用获准私密输入并保存在 OA。

下文分开记录源码事实与新华清本批契约。新增[去敏草稿 fixture](../../tests/fixtures/oa/home-travel-draft.json)为合成样例，`liveCapture=false`、`candidateOnly=true`、`verifiedForWrite=false`、`samplesDispatchable=false`。原[完整报销候选 fixture](../../tests/fixtures/oa/home-travel-expense.json)保持原件，SHA-256 `abb1eeb2e2773b0dc7c076a002afec488f4d2035364242b19564c63baa72b9ae`；不能将其虚构人员、城市、账户、单号或状态当成生产事实。

## 来源和复核范围

固定一手源码为本机 xasp 提交 `e5ece871ea88789e4dc5779931810244beb117bb`。本研究进程仅读取源码、业务 reference、去敏 fixture 及同批只读报告，核对文件摘要；没有执行旧 CLI、访问网络、读取凭据或用户记忆，也没有上传、创建、修订或提交真实单据。同批任务取得的真实只读证据在下文单独引用。新华清独立实现协议，不依赖旧 Python、托管 wrapper、私有 Harness 文件或旧任务缓存。

| 第一方来源 | SHA-256 | 证据用途 |
| --- | --- | --- |
| home_travel.py（xasp `apps/cli/src/oa_cli/home_travel.py:29`） | `a8d3353c2e11c58bafe249251ec4b7672c0c6594c810ffaaf8da0b4d9b1442f2` | workflow/form、字段、逐票行、金额与草稿执行入口 |
| CLI reference（xasp `docs/reference/cli/home-travel.md:1`） | `6a826bb34d88d99575476654c6dee1c689a0124841e91801eae3dfc9b8b45736` | check/draft 和历史恢复语义 |
| 业务 Skill（xasp `skill/oa/oa-home-travel-expense/SKILL.md:19`） | `ae19045ccc8ebcf9709aa7da44310f616c63bcef93d5a93d040324f1a5a7e5b3` | 人员、材料来源、居住地、未决与仅草稿边界 |
| 字段 schema（xasp `skill/oa/oa-home-travel-expense/references/schema.md:1`） | `b5f1b52129e09bcb97ac14ce08f36ea225bd9e2c6bf9aad098f1e4347e8d08d8` | 29 字段、3 子表、类型与编码 |
| 场景字段规则（xasp `skill/oa/oa-home-travel-expense/references/form-data.md:5`） | `cc98284b209945a35bf2526eacab83af2e1bfa9f4dca0d6e5fde5dbcf384bdcf` | 地点、票据行、费用与收款闭环 |
| 政策 reference（xasp `skill/oa/oa-home-travel-expense/references/policy.md:5`） | `44c8f9b663a07f4bb670b02959ffacd41867b5c5a952c1b6ffa2540edccce2b7` | 交通等级、实报金额与附加费；不代表现行政策已核实 |
| 共享草稿流程（xasp `apps/cli/src/oa_cli/draft_flow.py:96`） | `e637c47cdaf892f4ad12993d6e1fa2232252b8d23ddc5031c7d596b83d868a87` | 一次创建、已知 ID 回读、未决时禁止重建 |
| 共享人员与金额 helper（xasp `apps/cli/src/oa_cli/travel_expense.py:510`） | `c884adbafecb5228990dc110246601916ecb4e0f84c75004223655b808fd0062` | 独立被报销人 option、精确十进制候选 |
| 字段回读校验（xasp `apps/cli/src/oa_cli/draft_verification.py:50`） | `cf992b8ecf6f39659b49c1b9aeaf4ae6016e3b987494bc56dedd521c812f711c` | 表单、行键、文本及 option ID 比较 |
| 缺口归类（xasp `apps/cli/src/oa_cli/intake_normalize.py:55`） | `64744626edc99b0e400567aaf8542b3ffb46307b142afe72865a68ac5aeda7c0` | 到达时间/城市软缺口与旧文档差异 |
| 城市静态目录（xasp `skill/common/oa-shared/references/city-options.json:1`） | `71c6ecf1773f32cab7303de8acb4718b3458e8f9eba7dbbab4d07c7c03b2e73d` | 1 国家、34 省级地区、369 市级记录；国家/省/市 ID 与 label 配对 |
| 城市读取器（xasp `apps/cli/src/oa_cli/cities.py:55`） | `6f0a9aacd3c59b0bfa28cc02907708b8efa0e463e5e110dfcad8ed5b20fc6262` | 静态目录校验、本地唯一匹配；不依赖 OA 或 SDK |

## 模板、字段与环境绑定

源码给出 `workflowId=1290510326722355255`、`formId=1253331513746121491`、`formName=往返居住地费用报销`、`module=workflow`。连接须独立配置 `homeTravelExpense`。默认以 `bindingRequestId` 证明流程与表单配对。测试连接在部署方已核实配对后，可显式使用 `bindingVerification:"creatable-workflow"`，准备及创建前核对当前操作者可发起该精确流程，字段仍按本契约核对。生产连接使用参考单绑定。历史 fixture 的 `9007199254740993` 是合成值。 源码常量（xasp `apps/cli/src/oa_cli/home_travel.py:29`） · 字段定义（xasp `skill/oa/oa-home-travel-expense/references/schema.md:3`）

以下字段表完全按源码 schema 记录。`type` 与 `componentKey` 分列，保留 `SubCompany/Subcompany`、`EInvoice/EinvoiceComponent` 等实际拼写。源码没有提供远端 `required`、删除状态、最大长度、目标版本或实际写权限；它们必须由当前环境核实，不能由 fixture 补造。主表不带 `dataIndex`，各子表行号分别从 1 开始。字段 owner（xasp `skill/oa/oa-home-travel-expense/references/schema.md:16`）

| 主表名称 | dataKey | fieldId | type / componentKey | 编码 |
| --- | --- | --- | --- | --- |
| 申请人 | `sqr` | `1253331513746121564` | Employee / Employee | dataOptions |
| 申请单位 | `sqdw` | `1261546892588630022` | SubCompany / Subcompany | dataOptions |
| 申请部门 | `sqbm` | `1253331513746121565` | Department / Department | dataOptions |
| 申请日期 | `sqrq` | `1253331513746121566` | Date / DateComponent | content |
| 报销事由 | `ccsy` | `1253331513746121567` | Text / Text | content |
| 报销总额 | `bxze` | `1253331513746121570` | Money / Money | content |
| 附件 | `fj` | `1253331513746121569` | File / FileComponent | dataOptions |

往返居住地报销明细 `subFormId=1253331513746121563`。字段 owner（xasp `skill/oa/oa-home-travel-expense/references/schema.md:30`）

| 明细名称 | dataKey | fieldId | type / componentKey | 编码 |
| --- | --- | --- | --- | --- |
| 报销人 | `ccr` | `1253331513746121586` | Employee / Employee | dataOptions |
| 出发时间 | `cfsj` | `1253331513746121571` | Date / DateComponent | content |
| 出发地点 | `cfdd` | `1253331513746121572` | City / City | dataOptions |
| 到达时间 | `ddsj` | `1253331513746121574` | Date / DateComponent | content |
| 居住地 | `jzd` | `1290510429809958913` | City / City | dataOptions |
| 交通工具 | `jtgj` | `1253331513746121575` | Text / Text | content |
| 单据张数 | `djzs` | `1253331513746121578` | Number / NumberComponent | content |
| 金额 | `je` | `1253331513746121579` | Money / Money | content |
| 其他金额 | `qtje` | `1253331513746121583` | Money / Money | content |
| 合计 | `hj` | `1253331513746121584` | Money / Money | content |
| 附件 | `fj` | `1273440683525996545` | File / FileComponent | dataOptions |
| 特殊说明 | `tssm` | `1253331513746121585` | Text / Text | content |

发票明细 `subFormId=1261538251147984898`。字段 owner（xasp `skill/oa/oa-home-travel-expense/references/schema.md:51`）

| 发票名称 | dataKey | fieldId | type / componentKey | 编码 |
| --- | --- | --- | --- | --- |
| 上传发票 | `scfp` | `1261538251147984899` | EInvoice / EinvoiceComponent | dataOptions |
| 购买方 | `gmf` | `1298216086608240642` | Text / Text | content |
| 发票日期 | `fprq` | `1261538251147984900` | Date / DateComponent | content |
| 发票金额 | `fpje` | `1261538251147984901` | Money / Money | content |
| 实报金额 | `sbje` | `1271869477153382401` | Money / Money | content |
| 费用说明 | `fysm` | `1261538324246315034` | Text / Text | content |

收款账户信息 `subFormId=1266387299376275465`，单人候选的四字段统一用 `dataIndex=1`。字段 owner（xasp `skill/oa/oa-home-travel-expense/references/schema.md:66`）

| 收款名称 | dataKey | fieldId | type / componentKey | 编码 |
| --- | --- | --- | --- | --- |
| 收款人 | `skr` | `1266387299376275466` | Text / Text | content |
| 开户银行 | `khyx` | `1266387299376275467` | Text / Text | content |
| 银行账号 | `yxzh` | `1266387299376275468` | Text / Text | content |
| 付款金额 | `fkje` | `1266387299376275469` | Money / Money | content |

2026-11-08 同批任务已取得目标环境真实字段：只读报告（内部验收记录）返回 **37 字段**，全部 `required=false/deleted=false`，包含上表 29 项及下列 8 项。主表/子表附件实际组件为 `FileComponent`。这份真实字段证据优先于源码的字段缺省，不能因为旧 schema 未列住宿或到达地点，就声称目标表单不支持它们。

| 真实新增 dataKey | fieldId | componentKey | 所属 |
| --- | --- | --- | --- |
| `khyx` | `1253332209522434053` | Text | 主表 |
| `yxzh` | `1253332209522434054` | Text | 主表 |
| `skzhxx` | `1253331513746121568` | Text | 主表 |
| `yscdzt` | `1257760286414651393` | Text | 主表 |
| `yskm` | `1257760286414651394` | RelateBrowser | 主表 |
| `fjml` | `1310208958164459525` | Select | 主表 |
| `zsf` | `1253331513746121582` | Money | 往返明细 `1253331513746121563` |
| `dddd` | `1253331513746121573` | City | 往返明细 `1253331513746121563` |

住宿费 `zsf` 和到达地点 `dddd` 因而是已观察到的真实字段。本批支持将明确的 `destination` City 映射为 `dddd`，不从居住地推导；住宿费的完整业务映射、金额规则与费用资格仍未核实，本批不写。主表银行字段与收款子表有重名 dataKey，不能只按 dataKey 选择字段或把主表账户代替收款子表。逐日补贴、市内交通费、差旅天数和主表目的地没有出现在本次 37 字段中，不能借用差旅 fieldId。参考草稿 `1335418565068587009` 读取返回 `OA_BUSINESS_ERROR`，不能证明其身份、状态、归属或 workflow/form 绑定，也不据此修改、删除或复用；本报告 `productionWrites=0`。只读证据（内部验收记录）

OA OpenDoc `840712785760100353` 将 `POST /workflow/v2/queryFlowInfoByFlowIds` 的 `flowIds` 定义为审批数据 ID，最多 10 个。官方示例将 `access_token`、`userid`、`flowIds` 放在 query，响应实例标识为 `flowInfos[].flowRequest.id`。旧 XASP SDK 的 `query_flow_info_by_ids` 将 `flowIds` 放在 JSON，方法参数只有 ID 列表。SDK 分页变体同样使用 `flowIds`。要由流程定义 ID 核实所属表单，按 [OA 解析契约](oa.md#解析流程表单) 取得对应证据。SDK 方法（xasp `packages/sdk/src/oa_sdk/api/workflow/service.py:1693`）、SDK 路径（xasp `packages/sdk/src/oa_sdk/api/workflow/_constants.py:89`）、SDK 响应模型（xasp `packages/sdk/src/oa_sdk/api/workflow/models.py:1102`）

同批探针以流程定义 ID 调用该接口，返回 `OA_BUSINESS_ERROR`，未取得绑定证明。实际摘要（内部验收记录） 查找本操作者已有实例可用旧 SDK 的只读 `my_list` 和 `all_list`。SDK 对两者使用同一请求模型 `{userid,pageNo,pageSize,formIds?,workflowIds?}`，分别调用 `POST /api/workflow/list/paService/v1/getMyWorkflowRequestList` 和 `POST /api/workflow/list/paService/v1/getAllWorkflowRequestList`。当前 OpenDoc 对所有流程列表的精确过滤条件见 [OA 解析契约](oa.md#解析流程表单)。往返居住地写入仍按本契约核实当前操作者可读的参考单。SDK 列表方法（xasp `packages/sdk/src/oa_sdk/api/workflow/service.py:1328`）、SDK 请求及响应（xasp `packages/sdk/src/oa_sdk/api/workflow/models.py:891`）、SDK 路径（xasp `packages/sdk/src/oa_sdk/api/workflow/_constants.py:61`）

随后同操作者的本人发起列表实际返回 29 条记录，精确筛选得到两条 home 流程且创建人与配置操作者一致，选定一条只读参考单据。native CLI 公开投影先只确认 workflowId；同一受信客户端继续读取原始详情，最终确认 返回单号与参考单据一致、workflowId=`1290510326722355255`、nested `form.id=1253331513746121491` 且 `operatorOwnerMatches=true`，取得独立 home workflow/form 组合的真实绑定证明。该参考只证明关系，不复制业务内容、不替代当前身份，也不证明新建/修订权限或完整财务写入。列表与公开投影（内部验收记录）、最终绑定证明（内部验收记录）

## 人员、居住地与往返性质

连接中的 OA `operatorId` 是本次所有请求的 `userid`，按当前新华清身份契约核验 `queryEmployee.id`。申请人 `sqr` 为该明确操作者；被报销人 `ccr` 为本次独立解析的真实报销人。两者不相同仍不改变操作人、申请人或申请组织。人员零匹配、多匹配、无权限或原始候选不完整均阻止派发，不能为建单而替换成另一人。来源 helper 要求被报销人姓名精确、option ID 非空无首尾空白且 `type=user`，明确禁止回退申请人；新华清继续采用自己的严格人员 ID 与完整分页规则。[现有 OA 身份契约](oa.md)、来源 helper（xasp `apps/cli/src/oa_cli/travel_expense.py:510`）、业务身份边界（xasp `skill/oa/oa-home-travel-expense/SKILL.md:35`）

申请单位 `sqdw` 和部门 `sqbm` 跟随已核验申请人组织，不从发票抬头、报销人、A 用户名或实例所有者推导。收款人 `skr` 是独立的业务角色。账号始终用字符串，取自本次获准私密确认的分配或同一被报销人可核验的归档记录。旧脚本有 profile/历史收款回忆流程，新 CLI 不读取或依赖旧缓存。来源上下文检查（xasp `apps/cli/src/oa_cli/home_travel.py:115`）、业务输入（xasp `skill/oa/oa-home-travel-expense/SKILL.md:21`）、旧缓存行为（xasp `apps/cli/src/oa_cli/draft_flow.py:177`）

`cfdd` 是该张车票或行程材料明确记载的出发地点；`jzd` 是被报销人的居住地，不能把票据终点自动当成居住地。当前明确的居住地优先；历史值只有在单独授权、同报销人、同业务、有效记录和可靠归属均核实后才可作为来源，参考单号本身不提供这种证明。City 的 `optionId` 与完整 `content` 必须来自同一精确匹配记录，歧义或未知保留未决。地点 owner（xasp `skill/oa/oa-home-travel-expense/references/form-data.md:5`）、最新 Skill（xasp `skill/oa/oa-home-travel-expense/SKILL.md:37`）

“往返”是本次明确选择的业务类别，源码没有单独的往返性质枚举，也不要求机械凑成去程和返程两行。完整业务候选按每张真实车票一行，多票分别成行；没有返程事实就不补返程。`jzd` 不是“到达地点”字段，不因去程/返程而自动交换它与 `cfdd`。目标环境实际另有 `dddd` 到达地点，旧 builder 没有映射它；本批也不将用户的居住地暗写为到达地点。行生成规则（xasp `skill/oa/oa-home-travel-expense/references/form-data.md:15`）、不得补返程（xasp `skill/oa/oa-home-travel-expense/SKILL.md:39`）、真实字段（内部验收记录）

已有 requestId、参考单据、上传 ID 和发票 ID 均不能用于替代上述身份核验。参考单只证明当前 workflow/form 组合；恢复只接受本执行已经记账的对象，不把另一会话或“最近一张”草稿认成本次成功，不自动修订或删除未知归属单据。历史草稿边界（xasp `skill/oa/oa-home-travel-expense/SKILL.md:15`）

## City 候选目录与语义校验

一手城市源是有限静态资产 `city-options.json`，121,310 字节，`schemaVersion=1/source=administrative_area.sql`；reference 说明来自 `all_teams` 的中国有效数据，本次核对为 1 国家、34 省级地区和 369 市级记录。完整形状为 `countryId/countryName/provinces[]`，省记录含 `provinceName/provinceId/optionId/content/cities[]`，市记录含 `cityName/cityId/optionId/content/cityLevelId/cityLevelName`。`cityLevelId` 不是提交城市 ID，城市等级也不能用来断定住宿政策。城市 owner（xasp `skill/common/oa-shared/references/city-option-resolution.md:5`）、目录原件（xasp `skill/common/oa-shared/references/city-options.json:1`）

新华清将这份非秘密数据固定为[自有包资产](../../src/providers/oa/assets/home-city-options.json)，保持上述 SHA-256，使用自己的 TypeScript [读取及匹配实现](../../src/providers/oa/home-city.ts)，无需旧 Python 或工作区。必要的 `oa.city.search` 是本地候选查询；精确匹配返回同一记录的 ID/label，零个或多个候选不自动取第一条。home 输入即使已经给出三段数字和 label，也必须通过固定目录的精确 pair 核验；只通过正则不能证明城市身份，ID/label 错配、未知项、目录缺失或损坏均停止该事实编码。候选版本/目录摘要进入计划，准备后不得换目录悄然派发。

静态目录不证明当前 profile 的 OA 目录完全相同，也不证明本人的居住地；目标环境真实有效实例与静态候选冲突时停止使用冲突候选，保留实际回读证据。xasp `cities.py` 虽有 `/api/bcw/administrativeArea/cascade` 常量，但 `fetch_rows` 明确丢弃 client 后直接加载本地数据；当前 SDK 未给出该路由的已核实 method、请求或响应契约。本批不把未使用常量变成网络 API，也不在目录错误时联网兜底。实际读取路径（xasp `apps/cli/src/oa_cli/cities.py:107`）、目录冲突边界（xasp `skill/common/oa-shared/references/city-option-resolution.md:35`）

## 金额、时间与有效材料

完整 home 费用候选中的 Money 使用以元计的十进制金额字符串，两位小数；新华清内部核算应使用整数分，向 OA 输出元字符串。源码本身没有币种字段，不能从 Money 类型推断外币换算。旧 29 字段规则为每行 `hj=je+qtje`，无其他金额时 `qtje` 省略并按零计算；`bxze=sum(hj)`，单收款行 `fkje=bxze`。实测 37 字段新增住宿费 `zsf`，旧公式没有解释它如何参与合计，不能将这个旧公式当成当前完整财务契约，也不能无依据把住宿并入其他金额。本批 incomplete 不输出这些财务字段，服务器零默认值只报告为默认存在，不能当成已核实的零报销事实。公共金额单位（xasp `skill/common/oa-expense-common/references/expense-evidence.md:5`）、旧金额 owner（xasp `skill/oa/oa-home-travel-expense/references/policy.md:21`）、来源十进制组装（xasp `apps/cli/src/oa_cli/home_travel.py:157`）、实际字段（内部验收记录）

票面 `fpje` 与可报 `sbje` 分开。政策 reference 候选允许用户明确给出小于票面金额的实报金额，不允许按席别、比例或当前票价回推；同票行 `je` 应对应已经确定的 `sbje`。退改费用只有可靠关联原车票时才计入该行 `qtje` 且增加单据数，不能再重复计入 `je`；无法关联时的独立费用行仍需真实事实及专属费用资格。完整源码中的“单行单发票即用票面 amount 填 je”和“未给 sbje 默认票面”不等于当前人员已获准报销该金额。政策 owner（xasp `skill/oa/oa-home-travel-expense/references/policy.md:12`）、旧默认行为（xasp `apps/cli/src/oa_cli/home_travel.py:123`）

申请日期是明确业务输入，不能自动使用执行当天。完整行程向 OA 写 `YYYY-MM-DD HH`；必须保留输入/材料中的原始分钟证据及向小时投影的规则，`departure<=arrival`，没有真实到达时间不估算。home CLI reference、当前 Skill、旧 form-data 文档对此有冲突，见下表。日期范围或申请单只证明材料中的计划/陈述，不证明行程已执行、实际返程、票据归属或实付费用。输入语义（xasp `skill/oa/oa-home-travel-expense/SKILL.md:23`）、时间校验（xasp `apps/cli/src/oa_cli/home_travel.py:63`）

Harness 从本次 PDF 或其他材料核对事实。CLI 按原件摘要、日期、金额与来源核验材料，将普通 PDF 或 Word 支持材料写入主表附件。发票原件单独走票据入库、验真及同单关联。普通附件使用上传回执 `fileId`，发票专栏使用可回读的票据实体 `infoId`。[材料事实契约](material-facts.md) · [票据入库契约](invoice-save.md)

无票费用、账户、城市、时间、交通等级、金额或材料归属缺失时保留明确 missingFacts，不填假值、不把缺口改成零、不自动改为另一人或另一类报销。身份、权限、真正必填字段、重复票或未知创建结果不能通过“仅草稿”绕过。只有实时 schema 确实允许省略的业务缺项才进入 incomplete 草稿，结果固定 `businessComplete=false`。未决边界（xasp `skill/oa/oa-home-travel-expense/SKILL.md:40`）

## 初次创建材料草稿

公开输入必须显式带 `expenseType:"home-travel"` 与 `mode:"incomplete"`，CLI、目录/API、MCP 共用同一个 schema/执行器；拒绝其他 expenseType、额外身份/环境/requestId/formData/任意远端 ID 字段，不能静默转成差旅输入。事实、原件和人员来自本次获准任务，绑定与 `userid` 来自连接，不能由业务 JSON 覆盖。City option 是明确的业务值，其合法形状另受下面的 schema 限制。首次创建仅保存已知材料和行程。发票、财务和收款在取得草稿单号后，按本文的原单续办契约填写及回读。

输入字段为 `reimburseeName/applicationDate/reason/trips/materials`。`trips` 接收当次已知的 `origin/destination/residence/departureTime/arrivalTime/transport/documentCount/note`，未知项省略。City 来自同一条 OA 城市候选，含 `optionId` 和 `content`。新建的 `materials` 只传普通支持材料，可为空。传入 `kind:"invoice"` 会返回 `OA_HOME_EXPENSE_INVOICE_ROUTE_REQUIRED`，提示保留原件，创建材料草稿后按同一 `requestId` 和 `expenseType:"home-travel"` 办理入库、验真和挂单。明确提供的 0 张单据保留为已知事实。来源 City 示例（xasp `skill/oa/oa-home-travel-expense/references/form-data-examples.md:32`）

材料草稿保存主表 `sqr/sqrq/ccsy`、普通附件 `fj` 和每行被报销人 `ccr`。已确认的地点、居住地、时刻、交通工具与单据数分别写入对应的行程字段。每行 `tssm` 保留用户说明、该行缺项和材料草稿声明，派发前校验上限 100 个 UTF-16 单元。`prepare` 和首次写入会核实全部 37 个已知字段的归属、组件类型及可省略条件。

v3 自动读取申请人的 OA 主部门及所属单位，以已核验的部门和单位 ID 写入 `sqbm` 与 `sqdw`，随后逐项回读。代报时仍使用申请人的组织。OA 明确返回无主部门或未查到对应组织时，允许保留材料草稿，并在实时回执的 `missingFacts` 中列出组织待办。OA 返回歧义、跨类型组织或查询失败时，先停止此次创建。实时回执按字段列出哪些行仍缺地点、时间、交通工具或单据数，金额、票据、收款留给同单续办。缓存回执提示按原单读取最新状态。[申请组织解析](../../src/providers/oa/organization.ts)

`prepare` 验证计划并保存指纹，`apply` 核对同一输入、原件、模板、申请人组织、被报销人和版本。普通材料上传结束后，通过一次 `doCreateRequest(isnextflow=0,isNewFormData=true,isVerifyPer=1)` 保存并按回执单号回读。当前契约为 `home-travel-incomplete-v3`。v1、v2 使用原输入、执行记录和字段契约读取成功缓存和恢复结果。历史未派发计划须按当前契约重新准备。[统一写入契约](cli.md) · 来源单次创建（xasp `apps/cli/src/oa_cli/draft_flow.py:106`）

同对象回查须核对 request/workflow/form、申请人/被报销人、全部目标文本和选项、附件集合、各实际输入行以及待提交状态；存在 SUBMIT 日志、额外有效金额/银行/票据/交通行、身份或字段差异时不宣称草稿已正确保存。SOURCE 的 `bxze` 非空检查仅适用旧完整草稿，不适用于本批故意省略金额的材料草稿；新华清必须按本次真实字段集合完整比较。数值零服务器默认可以单独标记，但不能接受有实际业务含义的额外数据。旧 verify_saved（xasp `apps/cli/src/oa_cli/draft_flow.py:47`）、旧 verify_form（xasp `apps/cli/src/oa_cli/draft_verification.py:50`）

派发前记录步骤，同键同输入复用已有执行。结果未决且已知单号时，使用原执行记录和该单号只读回查。原创建结果未知时保留未决状态。`status` 和 `reconcile` 共用现有 SQLite 和绑定，记录摘要与可信对象 ID。创建回执、已有单据的续办操作以及正式提交各有独立语义。来源不确定保护（xasp `apps/cli/src/oa_cli/draft_flow.py:106`） · [统一恢复契约](cli.md)

## 源码冲突与待核实事实

| 已查到的来源事实 | 新华清处理与真实验收门槛 |
| --- | --- |
| 旧 form-data.md 允许估算到达小时并不标预估；当前 Skill 禁止航空猜时，CLI reference 要求真实时间，home_travel.py 将缺到达时间记 soft gap | 不估算到达时间；本批省略具体行程并保留待补。铁路时刻核验不是本批新增服务。 |
| home_travel.py 主表申请日期直接 date.today()，Skill 明确要求 applicationDate 来源 | 新输入显式提供日期，不继承运行当天默认；真实输入与回查逐字比较。 |
| 旧 helper Decimal.quantize 没有显式舍入模式；其他金额只在 extra>0 时写但总额包含 extra；零值 reportedAmount 通过 or 回退票面 | 完整财务进入开发前必须冻结负数、超精度、零实报和舍入规则；当前全部省略，不复制这些默认。 |
| policy.md 要求行 je 使用 sbje，旧 home builder 在一票一行缺额时用 amount | 材料金额不等于可报金额，不自动从票面补实报；仍需真实费用决策、分配和整数分闭环。 |
| 源 schema 共29字段；目标环境实测37字段，新增住宿费、到达地点及6个主表字段，全部可省略且未删除 | 真实字段优先；本批只写13种受支持事实映射中的已知值，包括明确到达地点；住宿与其他完整财务仍待契约。不用只读验证代替生产写入验收。 |
| fixture 中状态 code=6/desc=待提交、人员90001/90002、request9007199254740993皆为合成 | 状态映射、可编辑性、申请人身份与真实落库必须分别取得实际证据，不能用合成状态开闸。 |
| 源 schema 包含往返明细附件1273440683525996545，home_travel.py FIELDS/组装器并未写该字段 | 本批附件只写已选主表 fj；不凭 schema 存在就新增逐行附件。 |
| jzd 历史 reference 写“当前用户”，最新 Skill 写“同报销人” | 不在本批自动读取历史；后续获准使用历史时必须核实同被报销人和同业务，不能取操作者居住地。 |

对应冲突证据：旧场景时间规则（xasp `skill/oa/oa-home-travel-expense/references/form-data.md:17`）、当前 Skill（xasp `skill/oa/oa-home-travel-expense/SKILL.md:26`）、home 缺口与默认（xasp `apps/cli/src/oa_cli/home_travel.py:95`）、共享金额格式（xasp `apps/cli/src/oa_cli/travel_expense.py:91`）、[原 fixture](../../tests/fixtures/oa/home-travel-expense.json:350)。

本次研究和合成 fixture 不能给出真实材料、居住地、收款、票据资格或生产写能力结论。统一验收须分别记录代码实现、合成故障/幂等验证、目标环境只读元数据以及获准的真实草稿保存/回查证据；真实提交继续在当前授权之外。
