---
name: oa-auth
description: OA 应用会话。由获准维护者通过鉴权 CLI 查看状态、建立会话、续期或退出。
---

# OA 应用会话

先加载 [`huaqing-shared`](../huaqing-shared/SKILL.md)。OA 应用会话与 OA 操作者权限分别核对。维护者将部署授权的连接和操作者传给鉴权工具，业务宿主使用已授权的连接。

| 任务 | 维护 CLI | 工具 |
| --- | --- | --- |
| 查看会话 | `oa-cli auth status` | `oa_auth_status` |
| 建立会话 | `oa-cli auth login` | `oa_auth_login` |
| 检查并续期 | `oa-cli auth refresh` | `oa_auth_refresh` |
| 退出该连接绑定 | `oa-cli auth logout` | `oa_auth_logout` |

按 [`references/connection-setup.md`](references/connection-setup.md) 核对接入地址与授权。执行选项与状态含义见 [`references/session.md`](references/session.md)。
