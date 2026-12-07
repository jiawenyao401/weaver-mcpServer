---
name: oa-file
description: 按 OA 文件 ID 查询附件、获取在线预览链接或下载附件，核对原件摘要，或上传普通 PDF 和 Word 取得 fileId。发票原件使用 oa-invoice。
---

# OA 普通附件

先加载 [`huaqing-shared`](../huaqing-shared/SKILL.md)，固定本次授权的连接及操作者。

## 核对原件

宿主把用户已授权的原件字节提交给同一 OA 服务的 `POST /materials`。请求头含正确的 `Content-Length`、URL 编码的 `X-OA-Filename` 和原件 `X-OA-SHA256`。用宿主已授权的调用凭据。服务返回限时 `materialId`、`sha256`、字节数和期限，保持同一办理过程中的材料 ID 与任务键。

核对 PDF、OFD、Word（`.docx`、`.doc`）、PNG 或 JPEG 时，调用 `huaqing_oa_file_inspect`，在 `input.materialIds` 传 1–10 个材料 ID。按 `data.files[].index` 对应原件并保留摘要。

- 仅需附上的 Word 或 PDF 保持原件字节。需要取证时，按宿主已部署的文档解析能力核对文字、页号、段落或单元格。字节摘要和解析版本一致时复用本次解析结果。
- 文字乱码、扫描或字体问题导致事实不明确时，只使用已核实字段。获准的发票识别按 `oa-invoice` 办理。其余缺项请用户补证。
- 已验证的宿主可用 `offline-document-parser` 的 `input_sha256` 与本次原件摘要比对。中文文字页乱码时可按原验收路径使用宿主既有 PyMuPDF 补读该页。识别不出的事实保留待补。

## 上传及回执

调用 `huaqing_oa_file_upload`，在 `input` 传 `materialId` 和已核实的 `sha256`，在 `execution` 传 `confirm:true` 和原稳定键。普通上传处理 PDF、`.docx` 或 `.doc`。核对 `data.uploaded`、`data.fileId` 和 `data.receipt`。挂到表单时复用其 `fileId`；未决时按原执行号查询。

## 查询与下载

调用 `huaqing_oa_file_info`，在 `input.fileIds` 传已获准的 OA 文件 ID。返回的 `items` 和 `missingFileIds` 分别报告。

调用 `huaqing_oa_file_download`，在 `input` 传 `fileId`。宿主取返回的 `data.materialId`，通过同一授权连接 `GET /materials/<ID>` 获取原件，核对 `data.bytes` 和 `data.sha256` 后交付本次任务的文件。

## 在线预览

调用 `huaqing_oa_file_preview`，在 `input` 传已核对的 `fileId` 及部署启用的 `plugType`。WPS 中台使用 `WPS_MIDDLE_STATION_GENERIC`，永中使用 `YOZO_FCS`。只向获准用户交付返回的 `data.previewUrl`。
