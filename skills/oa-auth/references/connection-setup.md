# OA 鉴权接入

维护者使用部署提供的 HTTPS MCP 地址和有鉴权管理权限的调用凭据。连接标识、环境和 OA 操作者由部署预先授权。应用密钥和应用秘密由凭据提供方或私有标准输入交给 `oa-cli`。OA 操作者填写 OA 已授权的十进制 ID。

受保护的 `OA_MCP_TOKEN_FILE` 或受控环境 `OA_MCP_TOKEN` 只选一种。登录时从受控环境提供 `OA_APP_KEY` 和 `OA_APP_SECRET`，或用 `--input -` 送入包含 `appKey` 和 `appSecret` 的 JSON。两种来源互斥。应用凭据值留在获准的输入和服务端凭据存储中。
