# OA 会话状态与恢复

由获准维护者将以下占位地址、连接和操作者替换为部署给定值。OA 应用密钥和秘密由维护者通过已核对的受保护通道输入。

```sh
oa-cli auth status --url https://oa-mcp.example.com/mcp --connection TEST_OA
oa-cli auth login --url https://oa-mcp.example.com/mcp --connection TEST_OA --operator-id 12345
oa-cli auth refresh --url https://oa-mcp.example.com/mcp --connection TEST_OA
oa-cli auth logout --url https://oa-mcp.example.com/mcp --connection TEST_OA
```

- `oa_auth_status` 查询服务记录的会话状态及期限。状态为 `active` 时，实际业务权限仍需以 OA 响应为准。
- `oa_auth_login` 核对明确的操作者，建立服务持有的应用会话并返回脱敏结果。
- `oa_auth_refresh` 检查已绑定会话，需要时由服务端协调续期。
- `oa_auth_logout` 退出当前连接绑定。多个连接共享应用时，会话清理由服务端按绑定协调。

## 恢复 OA 应用会话

结果未决、退出码 11 或连接中断后，先查同一连接的状态。维护者按实际状态恢复。原已派发业务使用相同连接和稳定键或原 `executionId` 查询，保留回执，等待核实。
