# 完整差旅草稿与首提契约

适用于唯一已绑定差旅费报销模板，不创建额外模板。命令和参数以同一 operation schema 为准；开发和真实验收状态只记在[里程碑](../development-milestones.md)。固定来源摘要见批次报告。

## 输入与金额

只读核对同一张差旅或往返居住地单据的行程、收款字段是否已有值时，在 `oa.expense.inspect` 输入加 `includeFillStatus:true`。操作复用计算 `revision` 的同一份详情。`fillStatus.travel` 按现有行号报告出差人、出发时间、出发地、到达时间、目的地、交通工具的 `missing` 键。`fillStatus.payment` 按现有行号报告收款人、开户行、账号、付款金额的 `missing` 键。整段没有明细行时，行数组为空，`fillStatus.missingSections` 显式列出 `travel` 或 `payment`。同一回读还返回 `data.formUrl` 和主表已保存的 `fillStatus.recordedTotalAmount`。网页入口未配置时链接为 `null`。金额为空或不是可识别的非负金额时返回 `null`。该返回只检查相关控件是否有选中项或非空内容，`assessment` 保持 `not-assessed`。需判断金额、账号或政策有效性时调用相应专项操作。此摘要不会披露银行账号、收款人、行程时刻和城市原文。省略该开关时沿用原检查输出。同单实测（内部验收记录）

`oa.expense.inspect` 返回目标的业务 `revision`、状态、附件、票据引用和 `travelRowIndices`。行索引对应已有出差人的差旅明细。`revision` 覆盖身份、表单、业务字段、选项及物理行标识。状态、日志、界面属性及发票选项的临时 `optionObj.costTimeInfo` 排除在版本计算外。回执仅提供结构化检查证据。

`oa.expense.complete` 接受既有目标、expectedRevision、明确人员/部门/单位、日期、事由、目的地、收款明细、连续逐日行程与费用、材料决策和发票分摊。金额是非负两位小数字符串，使用整数分计算；不舍入、不套用历史补贴或推断账户。日期必须是真实日历日期；行程记录按自然日连续拆分，时刻精度为目标模板实际支持的小时，跨日交通必须拆分为逐日事实。

- 每日交通、住宿、市内交通、其他费用分别由发票分摊精确覆盖。每票分摊合计等于 claimedAmount，且不超过票面 totalAmount。
- 每日费用加明确补贴等于每日合计；逐日总额等于全部收款明细。补贴与票面金额分别计算，零补贴也明确提供依据。
- 每份既有附件必须有唯一材料决策：支持材料、纳入发票实体，或明确排除及理由。新发票使用专用票夹实体及其原件，不要求也不得为完成校验重复挂普通附件；已有历史附件关联仍须精确核对，附件 ID 与票据 infoId 分离。不能用空发票数组绕过未处理材料。
- 当全部非补贴费用为零且材料决策明确时，可表达仅补贴的完整事实；仍要求正总额、明确政策及收款，不能据此伪造票据。
- 每日备注写入“说明；补贴依据：依据”完整文本，合并不超过100个UTF-16单元。旧“不完整/不得提交”待补声明不能直接沿用为完整备注。

字段映射来源为固定 xasp SDK 与已捕获49字段生产元数据。`Subcompany`/`Workflow` 使用实际组件拼写。每次执行核对全部已知字段、子表与必填项，新增必填字段会阻止执行，而非忽略。

## 差旅草稿行程补写

`oa.expense.itinerary.fill` 对当前可编辑差旅草稿填入已确认的行程事实。输入 `targetRequestId`、`expectedRevision` 和 `rows`。每行指明已存在的行 `dataIndex`，可填写 `departureTime`、`origin`、`arrivalTime`、`destination` 和 `transport` 中已核实且待补的字段。目标行须有已选出差人。时刻使用 OA 小时格式 `YYYY-MM-DD HH`，同一行的出发和到达应在同一自然日，地点用 `oa.city.search` 取得的 `{optionId,content}`。保留既有字段、行身份、收款、金额、补贴和票据引用。

沿用原草稿的授权、目标占用、防重和只读恢复。以 `itinerarySaved:true`、`preservedFieldsMatched:true`、`readback:"live"` 确认本次补写，并使用返回的 `revision` 继续办理。`rowCount` 是本次输入的目标行数。专项保存保留草稿，`businessComplete:false`。

## 差旅草稿收款信息补写

`oa.expense.payment.fill` 使用 `targetRequestId` 和 `expectedRevision` 补写当前可编辑的差旅草稿，目标版本取 `oa.expense.inspect`。草稿归属、流程和表单均须核实。每次只使用一种收款来源。

- `payments` 接收 1–20 行本次已确认的 `{payee,bank,account,amount}`。每行 `amount` 为正的两位小数字符串，例如 `"80.00"`。付款合计须与本单已核实的主表报销总额及逐日合计相等。数组按顺序对应现有收款行，再补齐需要新增的行。
- `payment` 兼容单行 `{payee,bank,account}`。付款金额取本单已核实的主表报销总额及闭合的逐日合计。合计未核实则保留付款金额现状。
- `sourceRequestId` 指定同一出差人的本模板归档单。三个字段均省略时，CLI 在同一 OA 应用、连接和操作者范围内有界查找归档单。历史来源须匹配本单唯一出差人，并有唯一完整的收款行，付款金额按本单单账户规则处理。

显式收款资料来自本次获准私密输入，收款人可与出差人不同，回执中 `sourceRequestId` 为 `null`。开户行须非空。账号按原始字符串传递，校验时忽略空格和连字符，须包含 8–34 位数字且至少一位非零。目标已有不同的非空收款信息或额外收款行时停止。保存只派发收款字段，在同一应用下锁定目标，逐行回读并核实未触表单数据。公开回执只报告填写状态和执行信息。沿原执行确认、回查和防重，保留原草稿的待提交状态。

## 票据实体与验真

公开 `oa.invoice.query/inspect` 仍只报告原始状态，不声称可报。完整保存和提交使用内部资格核验：在当前操作者可见池完成查询、精确票号唯一匹配 infoId，再按同一实体读取票号、日期、购买方、总额。未删除、未占用及已使用金额为零均须有明确证据；缺值不补零。

验真通过需要实时详情中 `comm_info.pro.valid` 为明确真值。`oa.expense.invoice.verify` 先读取该票实时状态，已通过时直接复用。需要发起验真时使用固定 POST `/sapi/inc/biz/v1/valid`，tenant 头、运行时 JSON token、精确数值 `userid` 和 `info.id` 按定制协议构造。`1674` 为不适用，`6022`、`6028` 为额度拒绝，三者均保留草稿并阻止关联。独立入库、专栏关联、完整财务保存和首提各自只执行本身的操作。混合材料草稿按[差旅流程](expense-workflow.md)执行同一逐票验真协议。

范围仅为当前操作者可见池。空结果不证明全租户不存在；本表已有引用也不证明占用属于本单。若保存后 OA 将票据置为占用而未提供可验证归属，提交保守拒绝，不能推测“本单占用所以可用”。

## 保存与保全

prepare仅执行必要只读预检并保存摘要。apply要求原输入和明确确认；直接命令要求确认与稳定幂等键。完整保存限同一目标草稿，当前revision和附件序列必须精确匹配。

固定 `saveFormData` 只写本次可控财务字段，附件保持原样；未选/未触字段的未知业务内容、选项属性和物理行完整保全。受控选项按计划重建，允许OA显示信息富化，ID及显式内容/type仍须匹配。既有额外活跃费用或票据行不能静默保留为“完整”或删除。回查比对所有计划值和保全摘要；只接受源协议允许的金额零尾、整数、日期与人员显示补充等精确等价表达。

返回 `completeDraftObserved`、新的revision和总额，不输出银行信息。`businessComplete=true` 表示本次声明事实通过结构、金额及实时表单比对；不表示政策获批、付款或财务审计完成。cached表示历史成功，不是当前远端观察；cached不补造revision。

## 正式提交

`oa.workflow.submit` 仅处理该完整差旅草稿的首提。输入 `{expense:完整输入,remark?:说明}`，expectedRevision必须更新为完整草稿当前revision。提交授权与保存授权分开。

提交前再次核对全部财务值、revision、模板、申请操作者、待提交/可编辑且无SUBMIT日志、票据资格和验真。固定POST `/api/workflow/core/paService/v1/submitRequest`，query运行时token、精确数值userid/requestId及可选remark；不给审批节点、人员或后续节点动作覆盖参数。

提交后只读核实相同完整业务 revision、明确非草稿正向状态和新的 SUBMIT 日志。正向中文状态来自固定源码候选集合，目标部署实际状态仍需真实验收。状态未知、矛盾、异常归档、仍是草稿、缺日志或字段变化时保持未决。确认提交后返回 `receipt.state:"submitted"`、同一单号及执行 ID，并按连接的 `webBaseUrl` 提供原单地址。`submissionObserved` 表示提交已确认，审批和付款状态按各自实际结果判断。

## 本地并发与恢复

schema5以应用作用域加目标/票号hash原子认领资源，同一本地库中不同幂等键也不能同时写同一目标或把票据用于另一目标。linked可转交同一目标的下一次完整保存/首提，转交后重新读取当前revision；submitted阻止后续首提。派发后未决不自动过期。跨机器、不同状态目录和OA网页并发不提供分布式排他保证。

未派发失败释放新占用或恢复上次linked；派发不明保留占用。只有超过准备有效期加最长运行预算、零step的dispatching，可由显式reconcile原子标记WRITE_NOT_DISPATCHED并废弃旧owner。含任何派发step的历史绝不凭超时释放或重放。

status无凭据/网络。reconcile沿原输入和executionId只读核实明确目标，回执丢失也不重发保存/验真/提交。成功观察可确认本地资源归属，但原uncertain执行历史保持。未知结果继续退出11及已知ID；部署方保留原状态库与输入，不换键规避未决。
