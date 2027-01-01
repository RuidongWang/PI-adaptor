# PI-adaptor 接口契约

- 状态：**FROZEN**（2026-10-30；前三轮 `advisor` 阻塞项已处置，最终契约由 48 方法 schema、99 合法 fixture、27 错误、18 事件与 5 非法 fixture 的自动化门禁验证）
- 协议版本：`2.0.0`
- 上游基线：`@earendil-works/pi-coding-agent@1.3.0`
- 传输：SSH `direct-tcpip` 上的 WebSocket / JSON-RPC 2.0
- 路径：`/v1/racp/ws`
- 子协议：`pi-racp.v2.jsonrpc`
- 机器可读 schema：`docs/api/pi-adaptor.schema.json`

## 1. 范围与不变量

本契约定义 PI-IOS 与新版 Host 的完整交互。新版 Host 不实现旧 Host 的内部 Rust RPC，也不读取旧 Host 私有数据库；但保留原生 Pi v3 JSONL 会话文件。

必须成立：

1. WebSocket 只监听 `127.0.0.1`，只能经 SSH 隧道访问。
2. 除 `connection/initialize` 与 `connection/pair` 外，所有请求都要求设备令牌。
3. 所有写操作都携带 `context.requestId`；可重试写操作还必须携带 `context.idempotencyKey`。
4. 事件只通过持久游标去重；不得用墙钟时间判断新旧。
5. provider 密钥不落 Host 持久化：`provider/create|update` 与 seed 只校验并丢弃 `apiKey`，`turn/start` 的 transient `apiKey` 仅存在于请求与进程内存（排队时随队列条目）；密钥永不进入响应、日志、事件、错误体或 `meta/host-state.sqlite`（请求 digest 对 `apiKey` 脱敏）。
6. 运行中会话不得被静默换 provider/model，也不得被删除。
7. 删除会话前必须确认目标 ID；删除后不得继续返回该会话。

## 2. 传输、握手与身份

### 2.1 WebSocket

- 只接受文本帧；二进制帧以 close code `1003` 关闭。
- 单条控制帧 UTF-8 最大 1 MiB。
- `attachment/chunk` 的 base64 载荷最大 512 KiB；整帧最大 700 KiB。
- 升级请求必须携带 `Sec-WebSocket-Protocol: pi-racp.v2.jsonrpc`。
- 设备令牌使用 `Authorization: Bearer <token>`；不得放入 URL。
- 配对令牌前缀 `ppt2.`，设备令牌前缀 `pdt2.`。

### 2.2 JSON-RPC 帧

请求：

```json
{"jsonrpc":"2.0","id":1,"method":"session/list","params":{}}
```

成功响应：

```json
{"jsonrpc":"2.0","id":1,"result":{}}
```

失败响应（JSON-RPC 2.0 的 `error.code` 必须是整数；业务码放在 `error.data.code`）：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"session not found","data":{"code":"NOT_FOUND","requestId":"..."}}}
```

通知：

```json
{"jsonrpc":"2.0","method":"events/event","params":{"event":{}}}
```

`events/event` 的 `event` 必须按 §7.2 的 `kind` 匹配对应 payload schema；非法事件帧关闭连接。

### 2.3 握手

`connection/initialize` 的 `params`：

```json
{
  "client": {
    "name": "PI-IOS",
    "version": "0.6.0",
    "capabilities": {
      "attachments": true,
      "imageOutput": true,
      "skills": true,
      "providers": true,
      "sessionBranches": true
    }
  },
  "protocolVersion": "2.0.0"
}
```

结果：

```json
{
  "protocolVersion": "2.0.0",
  "server": {
    "name": "pi-adaptor",
    "version": "0.6.0",
    "hostId": "uuid",
    "piVersion": "1.11.0"
  },
  "connectionId": "conn_uuid",
  "roles": ["owner"],
  "policy": {
    "defaultPermissionMode": "ask",
    "allowedPermissionModes": ["ask", "auto"],
    "allowedSessionModes": ["agent"],
    "maxImageBytes": 20971520,
    "maxImagesPerMessage": 10,
    "approvalDisconnectSeconds": 86400
  },
  "capabilities": {
    "attachments": true,
    "imageOutput": true,
    "skills": true,
    "providers": true,
    "sessionBranches": true,
    "sessionDelete": true,
    "nativePiSessions": true,
    "providerClientKeys": true
  }
}
```

客户端收到结果后必须发送 `notifications/initialized`，之后连接才进入 online。

### 2.4 配对与撤销

`connection/pair` 只允许使用一次性配对令牌。配对令牌有效期 10 分钟，只能成功消费一次。配对连接在返回设备令牌后立即失去特权；客户端必须断开并用设备令牌重连，才能调用其他方法。

```json
{"deviceLabel":"iPhone","context":{"requestId":"req_pair"}}
```

结果：

```json
{"deviceId":"dev_uuid","deviceToken":"pdt2.<opaque>","hostId":"host_uuid"}
```

`connection/revoke` 只允许 owner：

```json
{"deviceId":"dev_uuid","context":{"requestId":"req_revoke"}}
```

结果：`{"revoked":true}`。重复撤销返回 `{"revoked":false}`，不得返回 500。

撤销成功后，Host 必须关闭该设备已建立的全部 WebSocket；该设备后续请求返回 `UNAUTHORIZED`。

`connection/rotate-token` 只允许当前设备调用：

```json
{"context":{"requestId":"req_rotate","idempotencyKey":"rotate-key"}}
```

结果：

```json
{
  "rotationId": "rot_uuid",
  "deviceId": "dev_uuid",
  "deviceToken": "pdt2.<new opaque>",
  "previousTokenValidUntil": "2026-10-30T00:05:00Z"
}
```

轮换是两阶段的：

1. Host 保留旧令牌 5 分钟并生成新令牌；同 `idempotencyKey` 重试返回同一待确认结果。
2. 客户端持久化新令牌后，用新令牌调用 `connection/confirm-rotation`。
3. 确认后旧令牌立即失效，其他旧连接收到 `events/closed`。

若 Host 在确认前重启，未确认轮换失效，旧令牌继续有效。

`connection/confirm-rotation`：

```json
{"rotationId":"rot_uuid","context":{"requestId":"req_confirm","idempotencyKey":"rotate-key"}}
```

结果：`{"confirmed":true}`。

### 2.5 设备记录

Host 只持久化令牌 SHA-256 哈希，不保存明文。设备记录至少包含：

```json
{
  "deviceId": "dev_uuid",
  "label": "iPhone",
  "role": "owner",
  "tokenHash": "64 hex chars",
  "createdAt": "2026-10-30T00:00:00Z",
  "lastUsedAt": "2026-10-30T00:00:00Z",
  "revokedAt": null
}
```

审计日志只写 `deviceId`、操作和结果码。

### 2.6 设备与配对令牌管理

- `device/list`：`{"context":{"requestId":"req_devices"}}` → `{"devices":[{...}]}`；只返回元数据，不返回令牌。
- `device/pairing-token`：owner 设备调用 `{"ttlSeconds":600,"context":{...}}` → `{"token":"ppt2.<opaque>","expiresAt":"..."}`。
- 配对令牌只通过当前 owner 的加密连接返回，不写日志、不写 URL。
- Host 也保留 `--pair` CLI 路径；CLI 必须通过 owner-only admin socket 请求当前 Host 签发，而不是启动第二个数据库写者。

## 3. 通用结构

### 3.1 Context

读取与一次性设备操作的 `context` 只必填 `requestId`。可重试写操作使用 `writeContext`，必须携带 `requestId` 与 `idempotencyKey`。审批/输入使用 `revisionContext`，必须携带 `requestId`、`idempotencyKey` 和 `expectedRevision`。

`writeContext` 示例：

```json
{"requestId":"req_uuid","idempotencyKey":"opaque"}
```

`revisionContext` 示例：

```json
{"requestId":"req_uuid","idempotencyKey":"opaque","expectedRevision":12}
```

同一幂等键收到不同参数时返回 `IDEMPOTENCY_CONFLICT`；同参数重试必须返回第一次结果或明确的 `CONFLICT`。过期幂等键也必须返回明确错误，不得当作新请求。

`CONFLICT` 的 `data.reason` 可为 `idempotency_key_expired` 或 `idempotency_outcome_unknown`。客户端应提示用户核对结果，不自动换键重发。

回执窗口为 24 小时。Host 在 `meta/host-state.sqlite` 的同一 WAL 事务中保存轮次及其开始或编辑回执，过期时归档设备与键的联合摘要。使用 SQLite 在线备份，或停服后连同 WAL、事件日志及游标文件一起备份。首次打开各表时一次性导入旧 `turns.json`、`idempotency.json` 和 `expired-idempotency.sqlite`，原件只作迁移前备份，不再双写；不可仅回退程序而沿用过期的旧文件。摘要不保存回执、请求正文或凭证。普通写入额度满时，新请求返回 `RATE_LIMITED`，设备撤销不占用这一额度，但仍执行相同的键冲突和重放检查。

幂等矩阵：

| 写方法 | context | 确认 |
| --- | --- | --- |
| `connection/pair` | `writeContext` | 一次性配对令牌消费 |
| `connection/revoke` | `writeContext` | 设备撤销 + 关闭连接 |
| `connection/rotate-token` / `confirm-rotation` | `writeContext` | 两阶段确认 |
| `device/pairing-token` | `writeContext` | 新令牌过期时间 |
| project/register/update/delete | `writeContext` | project 版本/删除结果 |
| session/create/configure/rename/archive/branch/delete | `writeContext` | session revision |
| `session/compact` | `writeContext` | 独立 turn 的幂等回执 |
| turn/start/interrupt/cancel | `writeContext` | turn 终态/幂等键 |
| `approval/respond` | `revisionContext` | revision + alreadyResolved |
| provider/create/update/delete | `writeContext` | provider revision/删除结果 |
| skill/install/update/delete | `writeContext` | skill 版本/删除结果 |
| attachment/create/chunk/complete | `writeContext` | 字节数/attachment 状态 |

### 3.2 Cursor

```json
{"epoch":"epoch_uuid","sequence":42}
```

`sequence` 是 Host 的**全局**持久序号（所有 scope/会话共用一条递增序列），不是每会话连续序号。因此：

- 会话级订阅只会收到该会话的事件，其间其它会话/主机事件的序号会穿插进来，「本会话收到的序号不连续」是正常现象，**服务端与客户端都不得**据此判定丢事件；
- 唯一的重同步信号是服务端显式返回 `CURSOR_EXPIRED`（epoch 变化，或游标所需事件已被保留窗口淘汰）。服务端在淘汰事件后必须维护可证明的保留水位，并在返回任何后续事件之前先判断游标是否仍可完整回放。

### 3.3 Project

```json
{
  "id": "proj_uuid",
  "label": "PI-IOS",
  "path": "/home/user/PI-IOS",
  "archived": false,
  "sessionCount": 3
}
```

项目路径必须规范化并确认是可访问目录。项目元数据由 Host 保存；删除项目只删除元数据，不删除目录。

### 3.4 Session summary

```json
{
  "id": "session-id",
  "title": "修复构建",
  "projectId": "proj_uuid",
  "projectPath": "/home/user/PI-IOS",
  "mode": "agent",
  "permissionMode": "ask",
  "providerId": "provider_uuid",
  "modelId": "model-id",
  "thinkingLevel": "high",
  "revision": 12,
  "status": "running",
  "activeTurnId": "turn_uuid",
  "archived": false,
  "readOnlyReason": null,
  "messageCount": 18,
  "source": "native-pi",
  "createdAt": "2026-10-30T00:00:00Z",
  "updatedAt": "2026-10-30T00:10:00Z"
}
```

`readOnlyReason` 非空时，所有会写 JSONL 的操作必须拒绝，并返回 `SESSION_READ_ONLY`。

`capabilities.sessionActivity` 为 `true` 时，Host 提供可选的 `status`（`idle`、`running`、`waiting_approval`、`waiting_input`、`queued`），并随状态变化发布 `session.activity.changed`。`activeTurnId` 仅表示当前未结束、非排队的轮次；没有这样的轮次时为 `null`。归档仍用 `archived` 表示，不属于运行状态。

### 3.5 Item

```json
{
  "id": "item-id",
  "itemType": "message",
  "kind": "message",
  "role": "assistant",
  "text": "partial or final text",
  "status": "streaming",
  "turnId": "turn_uuid",
  "toolName": null,
  "attachments": [],
  "content": {}
}
```

已知 `itemType`：`message`、`tool`、`compaction`、`approval`、`input`、`image`、`error`。客户端必须保留未知 `itemType` 与原始 `content`，不得崩溃或当作成功。

`compaction` 表示 Pi 在会话历史中写入的上下文压缩边界：`text` 是摘要正文，
`tokensBefore` 是压缩前上下文 token 数，`firstKeptEntryId` 是首个保留条目的 id。
它既会出现在 `session/attach` / `session/history` 的历史项里，也会在实时压缩完成后
以 `item.completed` 下发，客户端不应把它当作普通 assistant 消息折叠或隐藏。

### 3.6 Turn

```json
{
  "id": "turn_uuid",
  "sessionId": "session-id",
  "status": "running",
  "createdAt": "2026-10-30T00:00:00Z",
  "settledAt": null
}
```

`status`：`queued | running | waiting_approval | waiting_input | completed | interrupted | uncertain | failed | canceled`。

`turnProgress` 开启时，`turn.progress` 为该轮的**替换快照**，不对事件重复累加。`phase` 为 `running`、`retrying` 或 `compacting`，只在任务活动时表示当前阶段。`retry` 仅包含 `attempt`、`maxAttempts`、`delayMs`，不传上游错误正文。`requests` 为该轮 Pi 模型流请求次数（含 Agent 重试和摘要），`tokens` 为该轮模型返回的 `input/output/cacheRead/cacheWrite/total`；未上报的用量不计入。`sessionTokens` 为 Pi 会话累计值，包含已经压缩的历史。`context` 包含估算的 `tokens` 和 `contextWindow`；压缩后尚无新回复时 `tokens:null`，不可解释为零。没有可靠历史统计时可省略对应字段。终态只在 Pi 重试、续推和清理结束后发布一次，曾经失败但最终成功的回复为 `completed`。

`session/attach` 的 `snapshot.activeTurn` 携带当前阶段；可选 `snapshot.lastTurn` 提供最近已结算轮次的统计及停止原因，保留范围与 `turn/get` 相同。原生会话文件不写入 Host 阶段或审批信息。切换会话或重建快照时不合并其他轮次的进度。

`uncertain` 表示 Host 无法证明旧执行已停止或结果未落地；客户端不得显示为“已中断”。turn 可带 `settledReason`：

```json
{"settledReason":"agent_restarted_unconfirmed"}
```

`queued` 状态的 turn 在 `session/attach` 快照的 `queuedTurns[]` 中额外携带两个字段（仅快照）：

```json
{"text":"排队中的指令正文","attachmentCount":1}
```

`text` 是入队指令的 UTF-8 预览，超过 1 KiB 时标记省略。实际执行仍使用完整指令。`attachmentCount` 是入队时声明的附件数量。二者仅在恢复快照返回。Host 重启后队列消失，对应 turn 变为 `uncertain`。恢复快照中的流式条目也返回有界预览。

### 3.7 Attachment

```json
{
  "id": "att_uuid",
  "sessionId": "session-id",
  "kind": "input",
  "fileName": "photo.jpg",
  "mimeType": "image/jpeg",
  "byteLength": 12345,
  "sha256": "64 hex chars",
  "state": "ready",
  "createdAt": "2026-10-30T00:00:00Z"
}
```

`state`：`uploading | ready | failed | deleted`。消息和会话只可引用 `ready`。

### 3.8 Snapshot

```json
{
  "session": {},
  "revision": 12,
  "cursor": {"epoch":"epoch_uuid","sequence":42},
  "items": [],
  "activeItems": [],
  "activeTurn": null,
  "queuedTurns": [],
  "pendingApprovals": [],
  "hasMoreHistory": false,
  "replayComplete": true
}
```

## 4. 操作表

| 方法 | 角色 | 写 | 说明 |
| --- | --- | --- | --- |
| `connection/initialize` | anonymous/pairing/device | 否 | 握手与能力 |
| `connection/ping` | device | 否 | 心跳 |
| `connection/pair` | pairing | 是 | 交换设备令牌 |
| `connection/revoke` | owner | 是 | 撤销设备 |
| `connection/rotate-token` | device | 是 | 两阶段轮换当前设备令牌 |
| `connection/confirm-rotation` | device | 是 | 确认新令牌并废除旧令牌 |
| `device/list` | owner | 否 | 设备列表 |
| `device/pairing-token` | owner | 是 | 为新增设备签发一次性配对令牌 |
| `project/list` | owner | 否 | 项目列表 |
| `project/browse` | owner | 否 | 浏览服务器目录 |
| `project/files` | owner | 否 | 按相对路径搜索当前会话的项目文件 |
| `project/preview` | owner | 否 | 只读 UTF-8 文本预览 |
| `project/register` | owner | 是 | 注册目录 |
| `project/update` | owner | 是 | 改名/归档 |
| `project/delete` | owner | 是 | 删除 Host 元数据 |
| `session/list` | owner | 否 | 会话目录 |
| `session/search` | owner | 否 | 标题/历史搜索 |
| `session/get` | owner | 否 | 单会话元数据 |
| `session/create` | owner | 是 | 新建原生会话 |
| `session/attach` | owner | 否 | 快照与当前状态 |
| `session/history` | owner | 否 | 分页历史 |
| `session/configure` | owner | 是 | 模式/权限/provider/model/thinking |
| `session/rename` | owner | 是 | 写入 `session_info` |
| `session/enhance-prompt` | owner | 否 | 用会话模型改写草稿，不发送 |
| `session/archive` | owner | 是 | Host 元数据归档 |
| `session/branch` | owner | 是 | 从指定 item 创建新 JSONL |
| `session/compact` | owner | 是 | 空闲会话的手动上下文压缩 |
| `session/delete` | owner | 是 | 删除 JSONL 与独占媒体 |
| `events/subscribe` | owner | 否 | 订阅 Host 或会话事件 |
| `events/unsubscribe` | owner | 否 | 取消订阅 |
| `events/ack` | owner | 否 | 确认持久游标 |
| `turn/start` | owner | 是 | 开始或排队 turn |
| `turn/steer` | owner | 是 | 给正在运行的指定 turn 追加引导文字 |
| `turn/update-persistent` | owner | 是 | 按版本修改已发送的持续任务 |
| `turn/get` | owner | 否 | 查询 turn |
| `turn/list` | owner | 否 | `taskHistory`：按快照分页的轮次摘要 |
| `turn/lookup` | owner | 否 | `taskHistory`：只读查询本设备提交回执 |
| `turn/report` | owner | 否 | `taskReports`：按会话及轮次读取证据 |
| `task/notifications` | owner | 否 | `taskNotifications`：查询或设置已绑定设备的提醒开关 |
| `task/resolve` | owner | 否 | `taskNotifications`：核对无授权能力的定位符 |
| `usage/tokens` | owner | 否 | `tokenUsage`：按结算顺序增量同步会话用量，支持 `botsTokenUsage` 的主机可单独同步当前设备的 Bots 用量 |
| `turn/interrupt` | owner | 是 | 中断运行中 turn |
| `turn/cancel` | owner | 是 | 取消排队 turn |
| `approval/respond` | owner | 是 | 审批 |
| `approval/read` | owner | 否 | 读取待审批的大参数原文分段 |
| `provider/list` | owner | 否 | provider 列表（无服务端密钥） |
| `provider/create` | owner | 是 | 新建 provider |
| `provider/update` | owner | 是 | 更新 provider 元数据（apiKey 只校验不入库） |
| `provider/delete` | owner | 是 | 删除 provider |
| `provider/test` | owner | 否 | 验证认证/模型（Host 无服务端密钥） |
| `provider/discover` | owner | 否 | 发现模型 |
| `skill/list` | owner | 否 | 已安装 Skill |
| `skill/get` | owner | 否 | Skill 详情 |
| `skill/install` | owner | 是 | 从 Git/目录安装 |
| `skill/update` | owner | 是 | 更新安装副本 |
| `skill/delete` | owner | 是 | 删除安装副本 |
| `attachment/create` | owner | 是 | 开始上传 |
| `attachment/chunk` | owner | 是 | 上传分片 |
| `attachment/complete` | owner | 是 | 校验并发布 |
| `attachment/read` | owner | 否 | 读取图片分片 |

## 5. 项目操作

### 5.1 `project/list`

请求：`{}`。结果：`{"projects":[]}`。

### 5.2 `project/browse`

请求：`{"path":"/home/user"}`，省略时从用户 home 开始。

结果：

```json
{
  "path": "/home/user",
  "entries": [
    {"name":"PI-IOS","path":"/home/user/PI-IOS","kind":"directory","readable":true}
  ]
}
```

路径必须存在、可读、位于允许根下。符号链接必须解析后重新检查。

### 5.3 `project/register`

请求：`{"path":"/home/user/PI-IOS","label":"PI-IOS"}`。结果：`{"project":{}}`。同路径重复注册复用同一项目并更新 label。

### 5.4 `project/update`

请求：`{"projectId":"proj_uuid","label":"新名称","archived":true,"context":{"requestId":"req","idempotencyKey":"key"}}`。未提供字段不变。

### 5.5 `project/delete`

请求：`{"projectId":"proj_uuid","confirmProjectId":"proj_uuid","context":{"requestId":"req","idempotencyKey":"key"}}`。只删 Host 元数据；有活跃会话时返回 `SESSION_BUSY`，不得删除目录。

### 5.6 项目文件引用与预览

仅在 `capabilities.projectFiles` 为真时开放。两个方法都要求当前设备为 owner，会话必须关联仍存在的注册项目，项目路径必须与会话一致。客户端不得指定根目录。搜索和预览不进入事件日志或提交回执；它们本身不启动工具、不发送消息。用户确认引用时，客户端将相对路径放入草稿，模型后续读取仍走正常工具权限策略。

- `project/files` 请求 `{sessionId,query}`，匹配相对路径，不区分大小写。查询最多 256 UTF-8 字节，空串可用。返回 `{paths:string[],truncated:boolean}`，最多 40 条；扫描最多 10,000 个目录项、16 级子目录，排除符号链接、隐藏文件、常见密钥名和大型依赖/构建目录。`truncated` 表示结果或遍历有界，不保证列出全部文件。
- `project/preview` 请求 `{sessionId,path}`，仅接受项目内普通文件的相对路径（最多 1024 UTF-8 字节），拒绝绝对路径、`.`、`..`、软链接、多硬链接及非文本输入。返回 `{path,text,truncated}`，只读取最多 64 KiB 正文和一个探测字节，截断不切开 UTF-8 字符。文件名过滤不保证普通源码不含机密，配对设备必须可信。

## 6. 会话操作

### 6.1 `session/list`

请求：`{"includeArchived":true}`。结果：`{"sessions":[],"revision":1}`。

声明 `sessionPagination` 的 Host 支持 `limit`（1–200）和可选 `cursor`。首请求不带游标，每次续页沿用相同的 `includeArchived` 和 `limit`。结果附带快照总数 `total`，还有后续页时返回一次性 `nextCursor`。游标绑定设备和查询范围，快照最多保留 60 秒，失效返回 `CURSOR_EXPIRED`。只有所有页完整无重复并与 `total` 相符后才能清理本机缓存。单页摘要预算 512 KiB。旧客户端未分页且响应超限时返回 `PAYLOAD_TOO_LARGE`，不截断结果。

### 6.2 Session writer actor

Host 对每个会话只允许一个 in-process writer actor。actor 写入顺序固定为：

1. 获取/续租协作 lease。
2. 校验 canonical path、device/inode、文件大小、完整前缀哈希与当前 leaf。
3. 追加一条 Pi 原生 entry。
4. `fsync` 文件与目录。
5. 重新读取尾部和 leaf；验证恰好新增一条预期 entry。
6. 发布对应事件。

任一步失败或发现外部变化，会话进入 `SESSION_READ_ONLY`，原因必须是 `external_write_conflict | append_unverified | lease_unavailable` 之一。客户端收到后禁止继续发送，直到手动刷新成功或用户重新打开。

### 6.2 `session/search`

请求：`{"query":"build","limit":50}`。结果：`{"sessions":[]}`。搜索标题、项目名和正文；不得阻塞流式事件线程超过 2 秒。

### 6.3 `session/create`

请求：

```json
{
  "title": "可选",
  "projectId": "proj_uuid",
  "mode": "agent",
  "permissionMode": "ask",
  "providerId": "provider_uuid",
  "modelId": "model-id",
  "thinkingLevel": "high",
  "context": {}
}
```

结果：`{"session":{}}`。Host 必须创建 Pi `SessionManager`，cwd 取项目路径。

### 6.4 `session/attach`

请求：`{"sessionId":"session-id"}`。结果：`{"session":{},"snapshot":{},"replayComplete":true}`。

### 6.5 `session/history`

请求：`{"sessionId":"session-id","beforeItemId":"optional","limit":100}`。`limit` 范围 1–200。

结果：`{"items":[],"hasMore":false,"revision":12}`。

快照、分页和正文分块只返回原生当前叶节点所在分支的历史，不混入兄弟分支。附件回收例外：必须遍历所有分支的持久引用。

若历史项单独超出响应预算，Host 返回正文预览；存在 `textByteLength` 时，该值是原文的 UTF-8 字节数。
读取原文时发送 `{"sessionId":"session-id","textRange":{"itemId":"item-id","offset":0}}`，不可同时传分页参数。
原文响应沿用上述字段（`items` 为空、`hasMore` 为 false），增加
`textChunk: {dataBase64, totalBytes}`。每块至多 64 KiB，按解码后的字节数推进 `offset`。
收齐后将完整字节串解码为 UTF-8。条目不存在返回 `NOT_FOUND`，非法偏移返回 `INVALID_ARGUMENT`。

### 6.6 `session/configure`

请求：

```json
{
  "sessionId": "session-id",
  "mode": "agent",
  "permissionMode": "ask",
  "providerId": "provider_uuid",
  "modelId": "model-id",
  "thinkingLevel": "high",
  "context": {}
}
```

结果：`{"session":{}}`。运行中会话允许修改未来 turn 的配置，但不得改变当前 turn 的 provider/model；权限模式变更从下一次工具调用开始生效。

切换 provider/model 时按目标模型声明解析思考档位：优先保留支持的请求值或当前值，否则采用有效默认值、首个声明值或 `null`。仅修改权限或模式不重置档位。客户端以响应中的 `session.thinkingLevel` 为准；显式 `null` 表示清空。

新建和修改会话都只接受当前 Host 声明的模式。未实现计划审批执行器的 Host 拒绝 `plan`（`CAPABILITY_UNAVAILABLE`），不自动改为 `agent`；已有 Plan 会话必须显式切换为 Agent 后才能开始轮次。不支持的权限值返回 `INVALID_ARGUMENT`，不增加 revision。

### 6.7 `session/rename`

请求：`{"sessionId":"session-id","title":"新标题","context":{"requestId":"req","idempotencyKey":"key"}}`。结果：`{"session":{}}`。标题写入 Pi `session_info`。

### 6.8 `session/archive`

请求：`{"sessionId":"session-id","archived":true,"context":{"requestId":"req","idempotencyKey":"key"}}`。结果：`{"session":{}}`。归档是 Host 元数据，不修改 JSONL。

### 6.9 `session/branch`

请求：`{"sessionId":"session-id","fromItemId":"item-id","title":"optional","context":{"requestId":"req","idempotencyKey":"key"}}`。结果：`{"session":{}}`。新会话文件为 Pi v3 JSONL，父路径写入 `parentSession`；原会话不改。

普通会话和分支都在元数据提交后发布 `session.created`。同设备同键重试复用原会话；已提交但未确认的通知在 Host 启动时继续处理。

分支包含所选消息。实时消息必须使用已验证落盘的 `historyItemId`，历史消息使用原始 `id`。本机临时回显和流式占位项不能作为分支起点。

### 6.10 `session/delete`

请求：`{"sessionId":"session-id","confirmSessionId":"session-id","context":{"requestId":"req","idempotencyKey":"key"}}`。结果：`{"deleted":true,"sessionId":"session-id"}`。

拒绝条件：运行中、有排队 turn、被其他活动会话引用、目标不匹配、JSONL 在校验后发生变化。

删除先持久化 tombstone 和待清理的文件身份，之后才移除原生文件及附属数据。已标记的会话不可再启动或列出；同键重试、Host 启动及周期维护可继续未完成的清理。恢复时不能删除原路径上被替换的新文件。

### 6.11 项目与会话 tombstone

Host 持久化 project tombstone 与 session archive tombstone。目录扫描只产生候选；被 tombstone 覆盖的原生目录/会话不得重新出现在主列表。恢复显式取消 tombstone 后才可重新注册。原生会话文件外部消失时，Host 将对应会话标记 `session.deleted` 并保留 tombstone，不重建。

列表对账须确认会话空闲、父目录可枚举且原路径确实不存在；根目录离线、扫描遗漏或无权读取本身不能作为删除证据。

只要本次扫描还有未能检查的根目录、子目录或身份不明的文件，仍返回可见会话，但暂不因文件缺失而写入删除标记或清理附件。占位记录所在路径恢复出可验证的真实会话后，列表对账在同一次元数据保存中清退路径占位记录；不删除正文，也不发送 `session.deleted`。

原文件改名后，仅当原路径确认消失且扫描到唯一、可验证的同 ID 文件时才更新路径。身份不明确时不得报告删除成功。

首次写入在配置的 `sessionDir` 创建正文。刷新及首次写入重试会重新关联唯一可验证的原文件，并兼容旧默认目录中的正文。遇到重复 ID 时，列表保留其他会话并在该条目标记 `external_write_conflict`；访问冲突会话返回 `CONFLICT`。

### 6.12 `session/enhance-prompt`

仅在 `capabilities.promptEnhancement` 为 `true` 时提供。请求 `{sessionId,providerId,modelId,draft,apiKey?,providerBinding?}`。绑定必须与当前会话配置一致，变化时返回 `CONFLICT`；密钥沿用 `turn/start` 的绑定规则。草稿限非空 16 KiB UTF-8，响应 `{text}`。Host 用内置改写指令请求当前模型，只提供草稿，不附带历史、附件和工具，不写会话或幂等库。每会话只允许一个在途增强请求。返回文字是建议，客户端不自动发送。

### 6.13 `session/compact`

`manualCompaction:true` 时，提交 `{sessionId,providerId,modelId,context,apiKey?,providerBinding?,budget?}`。`context` 必须含幂等键，模型和临时凭据与当前绑定一致。只允许空闲、可写且已有历史的会话；繁忙时返回 `SESSION_BUSY`，不打断或排队。返回 `{turn}`，`turn.compact:true`。运行阶段、Token 用量、终态、`turn/get` 与中断复用任务协议，不接收引导或草稿。调用 Pi `session.compact()`，成功追加一条原生 `compaction` 并发布对应 `item.completed`；历史不足或已压缩时 `settledReason:nothing_to_compact`，其他摘要错误为 `compaction_failed`。不得伪造用户指令或修改已有历史。

## 7. 事件

### 7.1 订阅

`events/subscribe`：

```json
{"scope":"session","sessionId":"session-id","after":{"epoch":"e","sequence":41}}
```

结果：

```json
{"subscriptionId":"sub_uuid","starting":{"epoch":"e","sequence":42},"replayComplete":true}
```

`scope:"host"` 时忽略 `sessionId`。

`events/ack`：`{"subscriptionId":"sub_uuid","sequence":42}`。

ACK 仅推进本连接对应订阅的已投递游标。回放和实时事件共享每订阅 512 个未确认事件、2 MiB 未确认字节的上限，并检查 WebSocket 待发送字节。回放超限返回 `CLIENT_TOO_SLOW`；已建立的慢订阅收到 `events/closed`、`CLIENT_TOO_SLOW` 和 `lastSafeCursor`。客户端重建快照或重订阅，不必断开其他订阅。

游标无法满足时返回 `CURSOR_EXPIRED`；客户端必须调用 `session/attach` 或重新拉取目录。

订阅终态通知 `events/closed`：

```json
{"jsonrpc":"2.0","method":"events/closed","params":{"subscriptionId":"sub_uuid","code":"UNAUTHORIZED","message":"device revoked"}}
```

`notifications/initialized` 在握手结果后发送，`params` 为 `{}`；Host 收到前不得将连接标记为完全 online。

### 7.2 事件类型

每个事件 payload 同时含 `scope`、`kind`、`sessionId?`、`revision?`。

事件必须携带 durable cursor `{epoch, sequence}` 或 ephemeral `afterSequence`。所有 schema 定义的 payload 均为必填；客户端必须忽略未知 `kind` 并按 `resync.required` 处理连续无法理解的事件流。

| kind | scope | payload 必填 |
| --- | --- | --- |
| `turn.started` | session | `{turn}` |
| `agent.progress` | session | `{turn}`，阶段或用量发生变化时替换当前轮次进度 |
| `item.delta` | session | `{itemId,itemType,delta}` |
| `item.completed` | session | `{item}` |
| `tool.started` | session | `{itemId,toolName,input}` |
| `tool.updated` | session | `{itemId,delta}` |
| `tool.completed` | session | `{itemId,status,result,durationMs?}`，仅实际执行的工具带毫秒耗时，不含审批等待，历史工具项同样适用 |
| `approval.requested` | session | `{approval}` |
| `approval.resolved` | session | `{approvalId,status}` |
| `turn.completed` | session | `{turn}` |
| `turn.interrupted` | session | `{turn}` |
| `turn.failed` | session | `{turn,error}` |
| `session.changed` | host | `{session}` |
| `session.created` | host | `{session}` |
| `session.activity.changed` | host | `{status,activeTurnId}`，事件顶层含 `sessionId` |
| `session.deleted` | host | `{sessionId}` |
| `host.changed` | host | `{revision,entities}`，项目和模型服务变更使用 `projects` 和 `providers`。工作空间变更使用 `workspace`，仅向对应配对设备实时发送及重放。 |
| `resync.required` | host | `{reason}` |

事件示例：

```json
{
  "jsonrpc": "2.0",
  "method": "events/event",
  "params": {
    "event": {
      "scope": "session",
      "kind": "item.delta",
      "sessionId": "session-id",
      "epoch": "e",
      "sequence": 43,
      "revision": 13,
      "payload": {
        "itemId": "item-id",
        "itemType": "message",
        "delta": "world"
      }
    }
  }
}
```

## 8. Turn、审批与输入

### 8.1 `turn/start`

对需要密钥的模型服务，客户端在同一次请求中发送 `apiKey` 和 `providerBinding: {providerId, baseUrl}`。绑定取自本机凭证对应的服务和保存密钥时的地址。Host 在启动或入队前核对绑定。配置变化返回 `CONFLICT`，缺少绑定时提示升级客户端。自动生成会话标题使用相同的密钥绑定。

```json
{
  "sessionId": "session-id",
  "admission": "reject_if_busy",
  "input": {
    "text": "检查构建",
    "attachments": ["att_uuid"],
    "messageId": "client-message-id"
  },
  "context": {"requestId":"req","idempotencyKey":"key"}
}
```

`admission`：`reject_if_busy`（默认）或 `queue`。结果：`{"turn":{}}`。

`turnBudget:true` 时可加顶层 `budget`。普通任务至少指定一项正整数，可选 `maxRequests`（1–1000）、`maxTokens`（1–100000000）、`maxSeconds`（1–86400）。普通任务未指定项不限制。持续任务的默认值和不限设置见 [§8.1.3](#813-持续执行)。预算绑定该轮及幂等键；排队不消耗时间，启动执行后计时包括审批和重试。请求限制在 Pi 发起下一次模型流之前检查，包含重试和摘要；设置请求预算时关闭模型 SDK 隐式重试。Token 预算限制模型输出上限，并在响应后核算包含输入和缓存的总量；已发请求可超额，不是费用硬上限。显式指定正数 Token 上限时，成功响应缺失用量会停止后续执行。时间超限先通知 Worker 中止并释放待批操作，再等待执行清理，不能把不合作扩展视为已停止。预算触发时当前轮次为 `failed`，`settledReason` 为 `budget_requests`、`budget_tokens`、`budget_usage_unavailable` 或 `budget_time`；不撤销已执行操作，不取消其他排队任务。

可选顶层 `apiKey`（字符串，1..16384 字符，不得含 CR/LF）：会话绑定 provider 的 `authKind==="api_key"` 时**必须**提供，否则返回 `PROVIDER_SECRET_MISSING`（`data.field:"apiKey"`），且不会创建 turn；`authKind==="none"` 时该字段被忽略。密钥只用于本次执行（排队时留在 Host 进程内存的队列条目里），不落盘、不进响应/事件/`turn/get`/幂等结果。

`attachments` 只能引用同会话、`ready`、总数 ≤10 的图片。单条消息所有图片的声明字节总和不得超过 200 MiB（209,715,200 bytes）。纯图片消息允许 `text:""`。

### 8.1.1 `turn/steer`

仅在 `capabilities.turnSteering` 为 `true` 时提供。请求 `{sessionId,turnId,text,context}`，要求当前运行的准确轮次、非空纯文本（最多 16 KiB UTF-8）及 `context.idempotencyKey`。接受时返回 `{turnId,accepted:true}`，同设备同键重试不重复投递。一轮最多接收 16 条引导。收到的文字由 Pi 注入同轮上下文，在下次模型推理前处理；不会启动另一轮、修改权限或撤销已执行的工具。轮次未开始、已结束或正在停止时返回 `CONFLICT`；不属于所给会话返回 `NOT_FOUND`。若未收到确定回执，应先核对该轮，不得自动按新消息发送。

### 8.1.2 任务历史、报告与提醒

只有 `connection/initialize` 宣告相应能力时才使用。客户端还须核对认证 `connection/ping` 的 `hostId`、配对和本次连接。任务由 Host、会话与轮次共同定位，不用会话标题、文本、目录空闲状态推断。终态不被较早的活动事件覆盖。以下方法均需已认证 owner；任务历史是该 owner 可读的 Host 目录，回执和通知另按设备隔离。

- `usage/tokens {epoch?,after?}` → `{epoch,after,entries,hasMore}`。首次传空对象。每页至多 250 条，保存后以响应的 epoch 和 after 加条数继续。账本变更或游标超出范围时从 0 重放。每条仅含轮次 ID 原始 UTF-8 的 SHA-256 小写十六进制摘要、结算时间、部分上报标记和可选的本轮 Token 数。按服务器和摘要去重，缺少 tokens 代表未上报。独立保存，删除会话、项目或清理任务历史后仍保留用量。
- `botsTokenUsage` 为 true 时，可用 `usage/tokens {source:"bots",epoch?,after?}` 同步工作空间在所有项目的 Bots 用量。支持 `workspaceHostShared` 时沿用主机共享范围。使用独立游标，每条含 `source:"bots"` 和稳定随机摘要，其他字段和分页方式与会话相同。每次模型响应按收到时间记一次，含讨论、助手设计、分工、例行任务、返工和复盘。未获有效用量时省略 `tokens` 并标记 `partial:true`。不计预算预留或字节估算，不回填缺少可靠来源的旧记录。删除工作空间内容不会删除账本。账本不含消息、提示词、项目路径或密钥。
- `turn/list {limit?:1..100,cursor?:string}` → `{turns,total,retention,nextCursor?}`。默认 50，活动轮次优先，随后按结算时间倒序，保留最近 1000 项普通终态。`waiting_approval` 取当前审批状态。游标绑定请求设备、页大小与快照，单次使用、60 秒失效，最多 8 份快照。`CURSOR_EXPIRED` 需从头读，不能用未收齐或有重复轮次的分页覆盖缓存。已删除项目、会话和路径冲突的会话不可读。
- `turn/lookup {sessionId,idempotencyKey}` → `{turn:Turn|null}`。只查询该设备同一会话最近 24 小时内写入完成的 `turn/start` 回执，不触发提交。无可靠回执返回 `null`；过期或被删除的轮次也可能返回 `NOT_FOUND`。二者均不代表没有执行。原提交是否可重试仍受 §3.1 约束。
- `turn/report {sessionId,turnId}` → `{turn,state,evidence?}`。活动中或采集未完成为 `pending`，没有可信报告为 `unavailable`；`ready` 含 `{coverage,files,verification}`。报告不改变终态。`startedAt` 是可选执行起点，排队不计时。`progress.missingUsage:true` 表示至少一条模型响应没有有效用量；无有效用量显示未上报，有缺项显示部分统计，不能用 `sessionTokens` 替代。
- `coverage` 为 `workspace`、`partial` 或 `unavailable`。只读比较已注册工作区根（`.git` 目录）执行前后 Git 列出的常规文件标识、大小、修改时间和模式，含未被忽略的未跟踪文件；跳过敏感、隐藏、符号链接和硬链接等路径。最多扫描 5000 个文件、返回 100 项 `{path,kind:added|modified|deleted}`。超限或受限时清单可能不完整。不扫描文件内容；原有脏文件未再变化时不计入，重新写入相同内容也可能列出。并发变动归属未确认，不是 Agent 的提交差异。
- `verification` 含 `status`、`suites`、`passed`、`failed`、`skipped`。只识别本轮 bash 工具同一 `itemId` 的直接 Vitest JSON 调用和未截断的结构化输出，逐条核对断言、汇总、工具状态和退出码。计数按运行累计。`passed` 只代表已验证调用通过，不保证覆盖整个项目；`failed` 为有明确失败，`partial` 为跳过或只有部分证据，其他情况为 `unconfirmed`。不采信模型回复、普通命令成功或已有报告文件。
- `task/notifications {enabled?:boolean}` → `{available,enabled}`。省略参数只读，显式布尔值修改开关，设置相同值幂等。默认关闭；管理员只能配置一台设备及受保护的 Bark 密钥文件。会话提醒限该设备提交的审批、成功和失败事件，按轮次、事件及审批 ID 和版本去重。已开启结果通知的单人例行任务按项目和运行 ID 去重，发到主机绑定的设备。队列最多 1000 项，24 小时过期，最多尝试 5 次。每次投递前核对撤销、任务和审批有效性。外部接收与手机送达不是同一承诺。
- `task/resolve {locator:uuid}` 对单人例行结果返回 `{workspace:{projectId,topicId,runId}}`，客户端须核对私聊与消息归属。会话任务返回 `{turn,notice:{kind,sessionId,turnId,approvalId?,revision?},actionable}`。`kind` 为 `approval|completed|failed`。链接 `pi-ios://task/<设备 ID 的 SHA-256 前 24 个小写十六进制字符>/<随机 UUID>` 没有操作权限。只有未过期、仍匹配该设备的定位符才可解析；旧审批返回 `actionable:false`。进入审批需重新获取会话快照及当前版本，用户明确决定后单独调用 `approval/respond`，大参数仍需校验完整输入摘要。

### 8.1.3 持续执行

仅在 `capabilities.persistentMode` 为真时，在 `turn/start` 传入顶层 `persistent`。省略该字段沿用普通模式。iOS 输入区的 ∞ 只作用于下一次发送，发送后会重置。可以在「持续执行」里选模型、验收条件或纯文本模式。

```json
{
  "sessionId": "session-id",
  "input": { "text": "总结变更并给出复查步骤" },
  "persistent": {
    "enabled": true,
    "acceptanceCriteria": ["列明尚未验证的部分"],
    "requiredText": ["复查步骤"],
    "adaptiveThinking": true,
    "review": true
  },
  "budget": { "maxRequests": 12 },
  "context": { "requestId": "req-1", "idempotencyKey": "summary-1" }
}
```

- 初始目标取自非空 `input.text`，最多 16384 个 UTF-16 单元。两组条件各最多 10 条，每条最多 480 个 UTF-16 单元。`requiredText` 对最终回答区分大小写逐条匹配。`acceptanceCriteria` 由模型审查。空答、输出被截断、原文缺失或检测到构建与测试失败时，Host 在同一轮追加隐藏反馈，要求继续完成。
- `persistentAutoPlan:true` 时，首次执行由当前模型自动根据任务和用户条件生成待办步骤与验收条件。`plannerModelId` 可指定其他规划模型。自动规划未返回有效步骤时，保留用户原始目标、要求和已有计划。恢复任务优先复用检查点。
- `review` 默认开启，默认由当前模型在独立上下文中审查，可用 `reviewModelId` 指定其他模型。两个辅助模型必须属于当前服务商，使用同一临时凭据，均不提供工具。无效审查结果按未验证停止。关闭审查后保留程序化检查。`persistent.verification` 的 `checked` 仅表示原文匹配，`reviewed` 表示模型审查通过，`unconfirmed` 表示缺少验证。工作区文件和测试证据见 `turn/report`。
- 审查模型可以逐项确认待办步骤。Host 也会跟踪原文缺项是否减少、工作工具是否产生新结果以及进度更新。连续两次验收没有新进展会尝试重新规划，连续三次无进展、已重新规划三次又要求重新规划，或重复调用工具空转时，以 `persistent_no_progress` 停止并保存检查点。
- `textOnly:true` 关闭执行工具，适用于只支持文本生成的模型。支持工具时，模型可以调用 `get_time`、`update_progress`、`sleep_until`、`wait_for_event`、`request_input`、`submit_completion`。沿用会话的工具审批策略。拒绝审批或要求补充信息会结束本轮，保留待确认的检查点。已启用任务提醒的设备会收到不含目标和问题正文的提示。
- `adaptiveThinking` 默认开启，依据模型声明的档位、规划难度及进展调整执行模型的思考强度。`nativeReasoning:true` 仅限支持原生持续推理的 `gpt-6.3-astra` 和 `openai-responses`。使用 [Responses 持续推理](https://developers.openai.com/api/docs/guides/persistent-reasoning/) 的 24 小时推理期限与 clock，省略 effort。Host 在当前进程内按顺序回传完整输出项，禁用服务端存储。上下文前缀变化时停止，恢复会生成新的原生推理上下文。
- 持续模式默认使用 7200 秒、100 万 Token、100 次模型请求。规划、执行、审查和重试共用本轮预算，休眠和审批计时。显式指定正数 `budget.maxTokens` 时，成功响应缺失用量即停止。默认和不限时只统计已报告部分，缺失时标记 `progress.missingUsage`。
- 仅支持 `persistentUnlimitedBudget` 的持续任务可将某项上限设为整数 `0` 表示不限。省略字段表示采用默认值。时间和 Token 都不限且省略请求次数时，请求次数也不限。设置不限仍会记录用量、执行审批和无进展检测，服务商时限仍然生效。

| `turn/start` 的 `budget` | 运行时间 | Token | 请求次数 |
|---|---|---|---|
| 省略 | 2 小时 | 100 万 | 100 |
| `{"maxSeconds":0,"maxTokens":25000}` | 不限 | 25000 | 100 |
| `{"maxSeconds":600,"maxTokens":0,"maxRequests":0}` | 600 秒 | 不限 | 不限 |
| `{"maxSeconds":0,"maxTokens":0}` | 不限 | 不限 | 不限 |
| `{"maxSeconds":0,"maxTokens":0,"maxRequests":12}` | 不限 | 不限 | 12 |

`turn.budget` 记录实际生效的各项上限，`0` 表示不限。模型调用 `get_time` 时，不限项的上限和剩余额度都返回 `null`，避免被理解成预算已耗尽。

`agent.progress`、会话快照和任务记录的 `turn.persistent` 包含执行阶段、目标、补充要求、进展、失败尝试、验收次数和下一步。检查点随任务记录保存，受任务保留期限约束。手机断开连接时 Host 继续工作。等待阶段 `sleeping` 或 `waiting_event` 带有 `wakeAt`，单次等待最多 24 小时，期间不轮询模型。普通引导可提前唤醒。已认证的事件生产方可在 `turn/steer` 另外传入与 `turn.persistent.event` 相等的 `event` 字段，文本作为工具结果交付，错误名称或非等待阶段返回 `CONFLICT`。事件沿用引导的幂等和次数限制，Host 不会自行订阅外部 CI。

#### 编辑已发送的任务

`capabilities.persistentEditing` 为真时，使用 `turn/update-persistent` 修改同一任务。请求必须携带幂等键和打开编辑器时的 `turn.persistent.revision`，缺省版本按 0 读取。

```json
{
  "sessionId": "session-id",
  "turnId": "turn-id",
  "changes": {
    "goal": "核对构建和测试结果",
    "acceptanceCriteria": ["构建成功", "列出实际运行的测试"],
    "requiredText": [],
    "review": true,
    "budget": { "maxSeconds": 3600, "maxRequests": 50 }
  },
  "context": { "requestId": "edit-1", "idempotencyKey": "summary-edit-1", "expectedRevision": 0 }
}
```

- 成功响应为 `{"turn": ...}`，版本加一。首次编辑保留 `persistent.original`（首次发送的 `goal`、`options`、`budget`）。此前可直接读取目标、原始选项与 `budgetOverrides`。`criteria` 是当前生效的清单，可能包含自动生成的条件。恢复后仍沿用首次发送的内容。
- `changes` 至少指定一项，省略的选项保持原值。两个清单整组替换，空数组清空。手动改过的验收清单不再追加自动生成的条件。修改目标后重新规划。`plannerModelId`、`reviewModelId` 可用 `null` 恢复当前模型。可修改 `review`、`adaptiveThinking`，启动后需先暂停才能修改 `textOnly` 和 `nativeReasoning`。
- `budget` 完整替换预算配置，`null` 恢复默认值。运行中的新上限须高于本轮已用量，计时起点不变。单改预算不唤醒等待。编辑可恢复检查点时预算存入 `resumeBudget`，仅在恢复时使用，显式传入的恢复预算优先。
- 出队或后续模型调用使用新要求。旧规划与验收结果不能覆盖后续编辑。已执行的操作不会撤回。保存检查点不会触发恢复。版本过期、任务已结束且不可恢复或检查点已被恢复时返回 `CONFLICT`，请读取最新任务再核对。

#### 暂停和恢复

向 `turn/interrupt` 传入 `pause:true` 可暂停运行中的持续任务，释放 Worker，保留后续排队任务。普通中止和取消不提供恢复。Host 异常重启后将未确认任务标成 `uncertain`，不自动回放。请先核对会话与实际操作结果，再在同一空闲会话用新的幂等键、凭据和本轮预算发送以下请求。

```json
{
  "sessionId": "session-id",
  "input": { "text": "已核对已有结果，请继续完成复查步骤" },
  "persistent": { "enabled": true, "resumeTurnId": "turn-id", "confirmResume": true },
  "context": { "requestId": "req-2", "idempotencyKey": "summary-resume-1" }
}
```

仅 `paused`、`needs_input`、`blocked`、`budget_exhausted`、`uncertain` 可恢复。新轮次通过 `previousTurnId` 指向原轮次，继承原目标、选项和检查点，重置停滞与重规划计数。每个检查点只可恢复一次。恢复不会回滚已发生的外部操作。

### 8.2 中断与取消

`turn/interrupt` 与 `turn/cancel`：`{"turnId":"turn_uuid","context":{"requestId":"req","idempotencyKey":"key"}}`。结果：`{"turn":{}}`。

重复中断已完成 turn 返回相同终态，不产生第二次执行。Host 未确认中断前，不得推送 `turn.interrupted`。

### 8.3 `approval/respond`

```json
{
  "approvalId": "approval_uuid",
  "decision": "allow-once",
  "permissionMode": "ask",
  "context": {"requestId":"req","idempotencyKey":"key","expectedRevision":14}
}
```

工具决策：`allow-once | allow-session | deny`。Plan/Goal 决策：`approve | reject`。

`approval.requested` 和 `session/attach` 使用同一份审批投影。参数 JSON 超过 4 KiB 时，`input` 提供预览，`inputByteLength` 提供完整 UTF-8 字节数。客户端通过 `approval/read` 读取原文。

`approval/read` 参数为 `{"sessionId":"session_id","approvalId":"approval_id","revision":14,"offset":0}`。返回 `{"dataBase64":"…","totalBytes":12345}`，每段最多 64 KiB，`offset` 按原文字节递增。审批已结束、会话不匹配或无完整原文时返回 `NOT_FOUND`，版本不匹配时返回 `APPROVAL_STALE`，偏移越界时返回 `INVALID_ARGUMENT`。

对含 `inputByteLength` 的审批提交允许决策时，客户端须先展示完整参数供用户审阅，再在 `approval/respond` 中携带原文字节的 SHA-256 小写十六进制 `inputDigest` 及对应的 `context.expectedRevision`。缺少有效摘要时返回 `INVALID_ARGUMENT`。拒绝仍可直接提交。Host 会拒绝无法完整审阅的超限参数，单份审批参数上限为 16 MiB。

结果：`{"resolved":true,"alreadyResolved":false,"effectivePermissionMode":"ask"}`。

`allow-session` 只复用同一会话、同一工具和完全相同参数的授权；切换权限模式或删除会话即失效。目标、验收条件等执行要求变更后，旧审批以 `superseded` 结束，不计作拒绝；只改预算不会撤销审批。编辑结果尚未确认时，不允许再次覆盖或据旧任务授权，但仍可中止。

允许决策先持久化 `approval.resolved`，再唤醒工具或授予会话权限；写入失败不放行。工具审批投影携带 ISO 8601 `expiresAt`，到期自动拒绝，终态事件的 `status` 为 `expired`。收到 `alreadyResolved:true` 的客户端应移除对应卡片。

### 8.4 Bot 工作空间

RACP 2.0 的可选能力 `workspace`，仅限已授权的 owner。支持 `workspaceHostShared` 时，同一台主机的已配对所有者共享角色库和各项目的记录。仅允许访问已授权的项目，客户端不能指定其他设备。与 Pi 会话、工具批准和单人持续任务的授权互相隔离。

| 方法 | 参数与结果 |
| --- | --- |
| `workspace/inbox` | 空参数。返回最多 80 个任务摘要及是否截断，待决定项优先。存在单人计划时返回主机观测时间 `observedAt`，结果项可含 `notifyOnResult`、`resultTopicId`、`resultAt`。不含目标、正文、文件名、密钥或批准凭据。 |
| `workspace/read` | `projectId` → 含 `revision` 的项目快照。收到 `host.changed` 的 workspace 变化提示后重新读取；事件不承载正文。 |
| `workspace/steps` | `projectId`、`runId`、`before` → 同名参数和按时间正序排列的 `steps`。仅限当前配对设备与可访问的项目。首次传任务的 `archivedStepCount`，每页取该位置之前最多 10 条，下一页传原位置减去本页条数，减至 0 时结束。 |
| `workspace/results` | 单人例行任务历史。传 `projectId`、`topicId`、`before` 按时间正序读取游标前至多 10 条私聊结果。起始游标为话题的 `archivedResultCount`，每次减去返回条数。或传 `projectId`、`runId` 读取已归档的单次 `run` 和对应消息。 |
| `workspace/approve` | 按项目、审批 ID 与版本处理工具请求。需要主机支持 `workspaceTools`。 |
| `workspace/apply` | `projectId`、`key`、`expectedRevision`、`action` 及动作字段 → 最新快照。客户端每次新操作生成新键，重试保留原键和原参数。仅在实际调用模型或显式委托时提供临时密钥及服务绑定。 |
| `workspace/preview` | `projectId`、Base64 的 `archive` 和可选 `language` → v3 角色、团队、警告。预览不落盘；确认后以 `import` 提交相同内容。 |
| `workspace/export` | `projectId`、`teamId` → `manifest` 文本，排除执行记录与授权。 |

同键不同内容报 `IDEMPOTENCY_CONFLICT`；重复请求先查回执，不重跑。新键必须匹配预期版本，否则报 `CONFLICT` 并要求刷新。写操作在 SQLite 事务中提交状态和回执。进程重启不重发未确认的调用；交付前先记录写入意图，结果不确定时核对目标文件，不自动重写。

- `bot/team/topic/memory/send` 管理成员、讨论与选定的上下文；普通群聊的 `send` 一次只调用一名成员。模板只读取支持的文本，拒绝无法履行的强制权限、工具和验收合约。禁止执行模板脚本。
- `draft → plan → start` 或 `draft → start` 冻结成员角色和验收内容。支持 `pause/resume/edit/cancel`。只规划的任务恢复后仍停在待确认。预算跨阶段累计，调用前预扣，中断且无法结算时不返还预扣。目标、条件或成员配置变化会作废旧证据。
- 独立验证和审查均针对同一个交付摘要。文本规则为 `contains:`、`excludes:`、`heading:`、`jsonKey:`。非规则条件标记为模型意见，人工接收后状态是 `accepted`，而不是 `completed`。两者均不代表执行过编译、项目测试或部署。
- `accept` 必须提供任务 ID 和本次摘要。只允许项目根目录内单个非隐藏、非敏感的 UTF-8 文本目标，已有输入不超过 32 KiB。原文件存在时只写单独的提案，确认前复核目录和基线，冲突时不替换文件。
- 固定团队计划用 `routine/toggle/delegate/revoke`，最短间隔 15 分钟，默认只创建草稿。临时委托只允许纯文稿，最长 24 小时、最多 10 次。错过的触发不批量补跑。重启后必须重新委托。

#### 首席主持的自由讨论

主机声明 `workspaceFreeDiscussion` 时，`workspace/apply` 接受群聊动作 `discuss`。除常规项目、回执键和预期版本外，发送 `topicId`、`text`、默认模型的 `providerId`、`baseUrl`、`modelId`，以及可选 `providerKeys` 和 `toolPolicy`。主机按话题的 `coordinator` 确定群首席，拒绝私聊、额外密钥、指定发言人和任务级权限覆盖。群首席必须可用。其他成员缺少有效模型或授权时，不纳入本次候选，也不会改用其他模型。可访问同一项目的已配对所有者共享群消息和审批状态。

- 主机将用户消息 ID 作为 `discussionId` 和话题的 `pending`。每条公开回复携带 `discussionId`、`replyTo`、作者和模型信息。`topic.discussion` 给出当前 `botId`、`mode`、`toolPolicy` 以及可选 `focus`。模式为 `chair`、`opinion`、`inspect` 或 `operate`。状态或消息变化会触发 `host.changed`，客户端重新读取快照。内部决策、放弃发言和未通过校验的文本不会成为流式消息。
- 群首席根据本群最近 12 条历史（最多 12,000 个 UTF-16 单元）、当前对话、职责、共享记忆和本话题任务摘要选择下一位成员，也可以自己查证。被邀请者可不发言。有其他成员补充后，首席可以再次邀请同一成员。每次提问最多 6 次邀请、每人至多 2 次、20 次模型请求，最长 5 分钟。工具后续请求也计入。用量由模型回执记录。
- 首席可直接安静结束，或给出带 `outcome` 的判断。`met`、`partial`、`needsInput` 分别表示符合要求、仍有缺口、待用户补充。讨论不会创建、验收、暂停或改写任何 `Run`，也不使用自动委托。
- 未发送工具权限时仅讨论。`read_only` 允许指定成员在需要时查证，`coding` 还允许提出命令、写入或编辑。关闭讨论只读权限后仅可传 `none`。每次修改和命令都经 `workspace/approve` 逐次审批，`runId` 为空，决策仅允许 `deny` 或 `allow_once`。任务授权不适用。参数无法完整安全展示时拒绝操作。已完成工具记录可随消息携带 `tools`。
- `stopDiscussion` 仅携带常规字段、`topicId` 和本次 `pending` 对应的 `id`。旧版本快照只有在 ID 仍匹配时才能停止。保留已发出的观点，清理待审批项，拒绝迟到回复。`discussionStopped` 记录主动停止。重启后不会自动重放。已执行操作不会自动回滚。

#### 单人例行任务

主机声明 `workspaceSoloRoutines` 后，在项目范围调用 `workspace/apply`，使用 `action="routine"`、`dispatch="direct"`、`botId`、名称、目标、模型绑定、`timeZone`、`nextAt`（Unix 毫秒）和 `intervalMinutes`。不携带 `teamId`，不支持并行和文件交付目标。可传 `topicId` 指向同一助手的私聊。省略时优先选择助手版本相同的最近私聊，否则沿用最近私聊或新建。聊天历史不会自动成为任务输入。

- `schedule` 可选 `daily`、`weekdays`（周一至周五）、`weekly`、`interval`。日历计划按创建时区的本地时分触发，周计划沿用首次触发的星期。固定间隔最短 15 分钟。主机每 15 秒检查，到期时间随任务创建一并提交。同一计划不重叠，漏过多个时段仅执行一次。
- `notifyOnResult` 缺省为 true。`action="routineSettings"` 传入计划 `id` 和 `enabled`、`notifyOnResult` 中至少一项。停用会终止正在执行的自动任务并释放模型密钥。重新启用须按已保存的模型重新授权，跳过暂停期间的触发。`remove` 的 `target="routine"` 移除计划并保留历史。删除关联私聊或共享助手前须先移除计划。
- 按单次预算、工具权限和审批策略自动执行。`workspaceFullAccess` 支持 `toolPolicy="full_access"`，直接修改模式下可用服务用户权限操作项目外文件和执行命令，无逐次审批。副本模式下限制为只读工具。指派助手使用冻结的角色与模型配置，凭据只留在当前进程。重启后需要密钥的计划返回 `needsAuthorization=true`，需重新启用。
- 完成或失败与私聊消息一起提交。消息包含 `routineRunId`、`routineName` 和 `routineFailed`，任务包含 `resultTopicId`、`resultAt` 和 `notifyOnResult`。客户端据此合并实况与最终消息。重启中断的执行会在私聊说明失败，不重放工具。静音不影响私聊投递。主机重启后补交尚未排入提醒队列的结果，Bark 仅接收通用状态和无授权能力的链接。

#### 立即执行一次

主机声明 `workspaceRoutineRunNow` 时，可在项目范围调用 `workspace/apply`。提交 `action="runRoutineNow"`、计划 `id`、`projectId`、`expectedRevision`、`key` 和本次需要的 `providerKeys`。请求不能覆盖定时、成员、话题、权限或预算。主机将独立的运行记录与回执一并保存，随后开始执行。传输失败后用原键和原参数重试，不会重复执行。

- 新记录保留 `routineId`，标记 `manualRoutine=true` 和 `automatic=false`。从计划复制成员、模型、目标、验收条件和单次预算。手动调用的授权只用于这次运行，既不借用也不替换计划授权。计划可处于暂停状态。
- 单人结果及失败原因发送至原私聊，消息带 `manualRoutine=true`，遵循通知设置。团队执行沿用规划、写作、验证、审查及人工验收流程，无需限时委托，不扣除委托次数。
- 计划有活跃执行时拒绝重复启动并返回 `SESSION_BUSY`。定时检查碰到同一计划正在手动执行时保留 `nextAt`，后续检查再处理到期任务。手动团队任务等待验收时不会挡住下次定时触发。暂停计划只影响自动执行，删除计划会取消在途手动执行。主机重启不重放已提交的手动请求。

#### 编辑已有例行任务

声明 `workspaceRoutineEdit` 的主机支持在项目范围调用 `workspace/apply` 的 `action="editRoutine"`。传入 `projectId`、原计划 `id`、`key`、`expectedRevision` 和至少一个要变更的字段。主机原地更新该计划，递增 `editRevision`，并返回最新工作空间快照。计时器正常推进 `nextAt` 不改变 `editRevision`。重复提交使用原键和原参数。

| 可编辑字段 | 行为 |
| --- | --- |
| `name`、`goal`、`criteria` | 目标不能为空。条件最多 10 项，传空数组可清空。 |
| `nextAt`、`timeZone`、`schedule`、`intervalMinutes` | 新的时间须在未来 366 天内，单位为 Unix 毫秒。日历规则为 `daily`、`weekdays`、`weekly`，固定间隔 `interval` 支持 15 至 525600 分钟。旧团队计划省略 `schedule` 时为固定间隔。未改时间时省略 `nextAt`，避免覆盖定时器已推进的时间。 |
| `toolPolicy`、`approvalMode`、`deliveryMode` | 新策略仅用于后续执行。当前运行、已生成的待办、历史步骤和已生效工具操作均保持不变。 |
| `maxRequests`、`maxTokens`、`maxSeconds`、`maxRepairs`、`unlimitedRepairs` | 使用任务预算的数值范围。按次计算，不改主机默认预算。 |
| `notifyOnResult` | 限单个助手。保存后按最新开关投递尚未发送的结果提醒。 |

计划的成员快照、模型绑定、话题、文件目标及启用状态不能通过此动作替换。已启用的单人计划按冻结的成员模型验证编辑设备提交的 `providerKeys`，不复用其他设备的凭据。暂停计划编辑无需凭据。新授权仅用于后续执行，正在运行的任务保留原设备授权。团队编辑会清零旧委托的剩余次数，已启动的执行仍受旧委托期限和撤销操作约束。停用后重新启用会跳过错过的触发。

#### PI Bot 指派和复盘

快照中的 `chiefId` 标明首席。客户端按快照中的独立字段判断可用能力。

- 主机声明 `workspaceLibrary` 时，显式空字符串 `projectId` 代表主机的共享角色库。支持读取、模板预览与导出，角色写入接受 `bot`、`team`、`import` 及删除助手或团队。空库范围没有文件系统根路径，拒绝项目任务、话题、记忆与自动化。项目读写仍需校验路径与项目状态。
- `sharedLibrary=true` 表示角色、团队及模型取自共享库，项目快照版本随共享库或该项目任一写入递增。旧角色按 ID 和配置内容合并，ID 相同但内容不同的助手和团队分别保留并重映射引用。话题记录、任务快照、私有记忆、复盘开关及已授权的计划不随角色库共享。
- 主机声明 `workspaceTaskBudget` 时，`workspace/read` 在共享库和项目中均返回 `supportsUnlimitedTaskBudget=true` 和 `taskBudgetDefaults`。在 `projectId=""` 范围提交 `workspace/apply` 的 `action="taskBudgetDefaults"`，至少提供一个顶层预算字段，未提供的字段保留原值。变更在共享角色库持久保存，遵守共享库版本和请求去重规则，不启动任务或模型调用。
- `draft` 和 `routine` 逐项继承默认值，显式字段仅覆盖本次任务或例行计划。`edit` 未传的值取自已有任务。既有任务、例行计划及从历史任务衍生的改进草稿保留原预算。初始值为 `maxRequests=15`、`maxTokens=64000`、`maxSeconds=900`、`maxRepairs=2`。
- `supportsUnlimitedTaskBudget=true` 时前三项可独立传 0 取消上限。有限请求次数为 1 至 100，Token 为 1,024 至 1,000,000，时长为 10 至 86,400 秒。旧主机仅声明 `supportsUnlimitedTaskTokens=true` 时，仅允许 `maxTokens=0`。
- 快照声明 `supportsUnlimitedRepairs=true` 时，`taskBudgetDefaults`、`draft`、`routine` 和 `edit` 可传 `unlimitedRepairs=true`。自动返工和人工退回共用 `repairs` 计数，不受次数限制。`maxRepairs` 仍为 0 至 5，保留为关闭不限后的上限，0 禁止返工。仅传 `maxRepairs` 或显式传 `unlimitedRepairs=false` 均恢复有限模式。省略两项则继承原设置。旧快照缺少标志时按有限次数处理。
- 多轮返工的较早步骤与当前进度在同一事务内保存。`archivedStepCount` 缺省为 0，已归档的步骤可用 `workspace/steps` 读取，删除任务时一并清理。运行预算与已用次数按完整历史计算。
- 不限时仍结算用量，模型和委托限制继续生效。运行中编辑时长按累计执行时间重新计时。自动委托中提高预算或将有限值改为不限须先暂停。

- 当项目快照的 `supportsBotModels` 为真，`bot` 可保存 `providerId`、`baseUrl`、`modelId` 和 `thinking`。三项服务和模型字段均传空字符串可恢复跟随默认。旧版仅指定模型 ID 的配置使用对话或任务的默认服务。服务 ID 和地址都需要与目录一致。
- 私聊、群聊和首席设计按回复者的专用模型执行。模型偏好更新后，现有讨论的后续消息使用新值，已保存任务和例行计划仍使用冻结的成员配置。新回复、任务步骤和助手设计结果记录服务 ID、模型 ID 与所选思考强度。导入导出只使用角色和技能文本。闲时复盘继续使用单独授权的服务。
- `workspace/apply` 在调用模型时可传 `providerKeys` 数组，每项含 `providerId`、`baseUrl` 和 `apiKey`。同一服务只传一项，不与旧版 `providerBinding` 和 `apiKey` 混用。单次对话只提供回复者所需的授权。仅规划时只需协调人。已确定分工时按实际参与成员授权，尚未规划时可授权全部候选。服务端拒绝无关、重复或地址不符的凭据。跨服务任务的每次请求只使用对应服务的密钥，密钥不写入快照或回执。
- 普通任务省略 `dispatch` 时沿用 `teamId` 固定分工。`direct` 要求 `botId`，由一人规划和撰写。主机在写作步骤记录文本检查，人工接收后为 `accepted`。
- `chief` 无 `teamId` 时由项目首席分配，有团队时限群内分配。`assignment` 包含 `writers[{botId,task}]`、`testerId`、`reviewerId`。普通任务选一位作者，并行任务选两至四位。验证与审查须由不同成员执行，两人均不得参与写作或协调。首席返回非法分工时暂停，不能跳过检查。
- `topicId` 只关联相符的私聊或群聊。讨论请求可查看本话题最近五份任务的简要状态和分工，不携带交付正文和其他话题记录。派发时只使用编辑框内文字及已启用的项目和群话题记忆。选择不同受众时解除原话题关联。
- `revise` 携带 `id`、当前 `digest` 和修改意见 `text`。记录人工退回，消耗一次返工次数，废弃旧摘要，保留分工并停在 `planned`。用户确认 `start` 后修改及复验。
- `supportsBotDesign` 为真时，可用 `designBot` 传入当前首席私聊的 `topicId`、模型绑定和可选补充说明 `text`。只读取该话题最近最多 24 条消息，含补充说明共最多 24,000 个 UTF-16 单元，另附最多 64 个已有助手名称。只接收模型生成的 `name`、`prompt`、`skill`。每个设备和项目仅保留一份当前方案 `botDesign`。
- `enabled=true` 直接创建，成功后 `createdBotId` 标明新助手。重名时转入待编辑的 `ready`。省略或传入 false 时仅生成预览。`createDesignedBot` 以方案 `id` 和编辑后的文本确认创建。`discardBotDesign` 可取消或清除卡片，保留已经创建的助手。提交前再次验证首席版本、末条消息与方案 ID，变化后旧结果作废。
- `reviewSettings` 按 `bots` 和 `teams` 分别保存各 ID 的 `review` 与 `evolution`。`reviewSetting` 传入 `target`（bot 或 team）、`id`、`scope`（review 或 evolution）和 `enabled`。有授权时还须提供匹配的 `grantId`。关闭时允许同一授权内的旧版本请求立即停止对应复盘，其他任务不受影响。优先按任务 `teamId` 归属群组，非群组任务按 `botId` 或 `coordinator` 归属助手。关闭进化时模型只分析问题，忽略返回的经验和改进稿，暂停新建改进任务。已有结果保留。
- `idleReview` 开启时传 `enabled=true`、模型绑定、必要的临时密钥、`minutes`（1 至 1440）、`intervalMinutes`（5 至 60，短于有限授权时长）、`count`（1 至 10）、`maxTokens`（4096 至 128000）。`supportsUnlimitedReview` 为真时，时长、次数和单次 Token 可以各自传 0 表示不限。快照中 `until=0`、`unlimitedCount=true`、`maxTokens=0` 分别标明这三项不限。调用仍受模型自身限制。凭据仅存进程内，重启失效。撤销传 `enabled=false` 与该授权的 `id`。同一授权仍有效时可从稍旧的工作空间版本撤销。
- 全主机同一时刻只运行一项复盘。普通会话、持续任务、排队任务、讨论和团队工作优先。工作空间接近容量上限时 `reviewStorageLimited` 提示用户清理记录。每次复盘只发送当前任务版本的目标、验收条件、交付正文和最近的核验及退回记录。成功的复盘不重复派发，中断或失败的任务可在重新授权后再次尝试。
- 复盘保存在 `run.reflection`。原交付与验收凭据保持不变。`improve` 以来源任务 `id` 创建独立文稿草稿，使用原成员快照、分析意见及改进稿，清空交付路径、话题和执行授权。记忆需另行确认并通过 `memory` 保存。

字段和限制以同目录 JSON Schema 的 `params_workspace*` 与 golden 为准。

## 9. Provider 与模型

### 9.1 Provider 视图

```json
{
  "id": "provider_uuid",
  "name": "DeepSeek",
  "vendorKey": "deepseek",
  "type": "openai_compatible",
  "protocol": "openai_compatible",
  "baseUrl": "https://api.deepseek.com/v1",
  "authKind": "api_key",
  "hasApiKey": true,
  "apiKeyMask": null,
  "keyStorage": "client",
  "isDefault": false,
  "models": [
    {
      "id": "deepseek-chat",
      "displayName": "DeepSeek Chat",
      "contextWindow": 1000000,
      "maxTokens": 393216,
      "thinkingLevels": ["off", "low", "high", "max"],
      "defaultThinkingLevel": "high",
      "supportsImages": false
    }
  ],
  "createdAt": "2026-10-30T00:00:00Z",
  "updatedAt": "2026-10-30T00:00:00Z"
}
```

`hasApiKey` 的语义是「该 provider 需要客户端在 `turn/start` 提供 API key」，即 `authKind === "api_key"`；Host 不保存任何密钥，所以 `apiKeyMask` 恒为 `null`，`keyStorage` 恒为 `"client"`。旧客户端据 `hasApiKey` 仍应把 provider 视为可用（不得因本字段把它标成 `unavailable`）；本机没有密钥时，发送会以 `PROVIDER_SECRET_MISSING` 显式失败。

### 9.2 `provider/list`

请求：`{}`。结果：`{"providers":[],"revision":1}`。任何密钥明文都不得出现；Host 也不持有可读的密钥。

### 9.3 `provider/create` / `provider/update`

请求：

```json
{
  "provider": {
    "name": "DeepSeek",
    "vendorKey": "deepseek",
    "type": "openai_compatible",
    "protocol": "openai_compatible",
    "baseUrl": "https://api.deepseek.com/v1",
    "authKind": "api_key",
    "apiKey": "temporary plaintext input",
    "models": []
  },
  "context": {}
}
```

`provider/update` 还需 `providerId`。`apiKey` 只做校验：`authKind==="api_key"` 时必填、`none` 时禁止，校验后即丢弃；Host 从不保存密钥，因此省略 `apiKey` 不会“保留”任何服务端密钥。结果：`{"provider":{}}`。

Host 不自动导入旧 `~/.pi-desktop` provider 或密钥；现有配置必须通过 iOS 重新导入或录入。响应和日志永远不得返回密钥明文。

创建与更新均要求 `vendorKey` 在不同 provider 间唯一；占用其他 provider 的值返回 `CONFLICT`，不改变原记录。

v2 CRUD 首版只接受 `authKind: api_key | none`。若只读外部 provider 带 OAuth 凭据，可出现在列表中但不可由 v2 新建或修改。

`baseUrl` 默认支持公网 HTTPS 和回环网关。服务器管理员可在 `config.json` 的 `allowedHttpProviderOrigins` 中登记远程 HTTP 服务的协议、主机和端口，允许访问该来源的公网或私网地址。创建、更新、发现模型和运行请求都应用此配置。链路本地、云元数据、IPv6 映射地址及重定向仍会被拒绝，连接到 DNS 校验后的地址。

### 9.4 `provider/delete`

请求：`{"providerId":"id","confirmProviderId":"id","context":{"requestId":"req","idempotencyKey":"key"}}`。结果：`{"deleted":true}`。若目标仍是默认项，Host 清空默认项但不自动选择替代项。删除不需要清理服务端密钥（从未落盘）；客户端应自行清除本机保存的对应密钥。

### 9.5 `provider/test` / `provider/discover`

`provider/test` 请求 `{"providerId":"id"}`：`authKind==="none"` → `{"ok":true,"checkedAt":"..."}`；`authKind==="api_key"` → `{"ok":false,"checkedAt":"..."}`（Host 没有密钥可供验证，`ok:false` 不代表 provider 不可用）；未知 `providerId` → `NOT_FOUND`。本版本不提供 `apiKey` 参数。

`provider/discover` 仍是两种互斥形态：

- `{"providerId":"id"}`：仅 `authKind==="none"` 可用；`api_key` provider 返回 `PROVIDER_SECRET_MISSING`（`data.field:"providerId"`），因为 Host 不再持有密钥。
- `{"baseUrl":"…","apiKey":"…"}`：日常发现模型的路径，密钥只在该请求内使用，不落盘、不进幂等或响应。

`discover` 结果：`{"models":[]}`，仅返回发现结果，必须由客户端显式保存后才改变 provider。

## 10. Skill 管理

### 10.1 Skill 视图

```json
{
  "id": "skill_uuid",
  "name": "example",
  "description": "Example skill",
  "source": {
    "type": "git",
    "url": "https://github.com/example/skills.git",
    "subdir": "example",
    "ref": "main",
    "refType": "branch"
  },
  "installedAt": "2026-10-30T00:00:00Z",
  "updatedAt": "2026-10-30T00:00:00Z",
  "status": "ready",
  "path": "/home/user/.pi/agent/skills/example"
}
```

`source.type`：`git | directory`。本地目录来源必须有 `path`；Git 来源必须有 `url`，可选 `subdir` 与 `ref`。指定 `refType: "commit"` 时，`ref` 使用完整的 40 位 SHA-1 或 64 位 SHA-256 提交哈希，且远端须允许按该对象获取。

### 10.2 操作

- `skill/list`：`{}` → `{"skills":[]}`
- `skill/get`：`{"skillId":"id"}` → `{"skill":{},"instructions":"SKILL.md body"}`
- `skill/install`：`{"source":{},"replace":false,"context":{"requestId":"req","idempotencyKey":"key"}}` → `{"skill":{}}`
- `skill/update`：`{"skillId":"id","source":{},"context":{"requestId":"req","idempotencyKey":"key"}}` → `{"skill":{}}`
- `skill/delete`：`{"skillId":"id","confirmSkillId":"id","context":{"requestId":"req","idempotencyKey":"key"}}` → `{"deleted":true}`

Git 操作必须使用受控子进程、超时、目录边界和来源 URL 白名单。失败或结果不确定必须显式返回，不能伪装成功。

Git 来源只允许公开 HTTPS URL；拒绝私网/回环/链路本地目标和重定向。本地目录来源必须解析 realpath 并位于配置的允许根目录（默认当前服务器用户 home）内，拒绝符号链接逃逸。

安装/更新顺序：

1. 下载或复制到 staging。
2. 验证 `SKILL.md`、来源不可变 commit 或内容哈希、路径边界和符号链接逃逸。
3. 发布到不可变版本目录。
4. 原子切换 Host 指针。
5. 更新 registry。

每个新 turn 开始前调用 `resourceLoader.reload()`。运行中的 turn 使用启动时解析的 Skill 版本；reload 失败时该 turn 以明确错误终止，不得静默使用旧版本。

## 11. 图片

### 11.1 上传

`attachment/create`：

```json
{
  "sessionId": "session-id",
  "fileName": "photo.jpg",
  "mimeType": "image/jpeg",
  "byteLength": 12345,
  "sha256": "64 hex chars",
  "context": {}
}
```

结果：`{"attachmentId":"att_uuid","chunkSize":524288,"expiresAt":"..."}`。

`attachment/chunk`：

```json
{"attachmentId":"att_uuid","offset":0,"dataBase64":"...","context":{"requestId":"req","idempotencyKey":"key"}}
```

结果：`{"receivedBytes":12345}`。offset 必须连续；重复同 offset + 同内容返回已接收字节数。

`attachment/complete`：

```json
{"attachmentId":"att_uuid","sha256":"64 hex chars","context":{"requestId":"req","idempotencyKey":"key"}}
```

结果：`{"attachment":{}}`。长度或哈希不符时返回 `ATTACHMENT_INVALID` 并删除临时文件。

### 11.2 读取

`attachment/read`：`{"attachmentId":"att_uuid","offset":0,"length":262144}`。

结果：`{"attachment":{},"offset":0,"dataBase64":"...","eof":false}`。

### 11.3 边界与清理

- 原始文件字节 ≤ 20 MiB（20,971,520 bytes）。
- 每条消息 ≤ 10 张；只接受 `image/jpeg`、`image/png`、`image/webp`。
- 单条消息图片声明总字节 ≤ 200 MiB；staging 总量 ≤ 1 GiB/用户，超过时返回 `PAYLOAD_TOO_LARGE`。
- 解码后像素总数 ≤ 100,000,000；超过时返回 `ATTACHMENT_INVALID`。
- 必须校验文件魔数，不信任客户端 MIME。WebP 动图只解码首帧。
- 未完成上传 1 小时后失效；孤儿 blob 24 小时内清理。
- 删除会话时删除无其他引用的 blob；仍有引用的 blob 保留。
- 输出图片以 `image` item 引用 `attachmentId`，不以 base64 持久化。
- 提交顺序必须是：发布不可变 blob → 标记 attachment `ready` → 追加消息引用 → 发事件。消息追加失败时产生无引用 ready blob，由 24 小时保护窗后的 GC 清理。
- GC 以已提交 JSONL/消息中的媒体引用为权威来源，引用计数仅为派生缓存；每次删除前重新扫描引用并应用 24 小时保护窗。

## 12. 错误模型

标准 JSON-RPC 错误码：

- `-32700` parse error
- `-32600` invalid request
- 这两类响应允许 `id:null`，不携带 `error.data`；其余错误必须带 `error.data.code`。
- `-32601` method not found
- `-32602` invalid params
- `-32603` internal error

应用错误使用 `-32000..-32099`，业务码放在 `error.data.code`：

| numeric | code | 状态上下文 | 可重试 |
| --- | --- | --- | --- |
| `-32001` | `UNAUTHORIZED` | 令牌缺失/无效/撤销 | 否 |
| `-32002` | `FORBIDDEN` | 角色不足 | 否 |
| `-32003` | `PROTOCOL_MISMATCH` | 协议或 schema 不一致 | 否 |
| `-32004` | `INVALID_ARGUMENT` | 参数/schema 失败 | 否 |
| `-32005` | `NOT_FOUND` | 目标不存在 | 否 |
| `-32006` | `CONFLICT` | revision/状态冲突 | 是 |
| `-32007` | `IDEMPOTENCY_CONFLICT` | 同 key 不同参数 | 否 |
| `-32008` | `CURSOR_EXPIRED` | 游标过期 | 是（需快照） |
| `-32009` | `CLIENT_TOO_SLOW` | 订阅积压 | 是（需重订阅） |
| `-32010` | `PAYLOAD_TOO_LARGE` | 帧或参数超限 | 否 |
| `-32011` | `APPROVAL_EXPIRED` | 审批已失效 | 否 |
| `-32012` | `APPROVAL_STALE` | revision 不匹配 | 是（重新拉取） |
| `-32013` | `SESSION_BUSY` | 会话运行中/有队列 | 否 |
| `-32014` | `SESSION_READ_ONLY` | 会话损坏/不支持/外部占用 | 否 |
| `-32015` | `PROVIDER_NOT_CONFIGURED` | 目标 provider/model 不可用 | 否 |
| `-32016` | `PROVIDER_SECRET_MISSING` | 客户端未在 `turn/start` 提供密钥，或 saved provider 发现无服务端密钥 | 否 |
| `-32017` | `PROVIDER_IN_USE` | 运行中会话使用中 | 是 |
| `-32018` | `SKILL_SOURCE_UNAVAILABLE` | Git/目录不可达 | 是 |
| `-32019` | `SKILL_CONFLICT` | 同名安装冲突 | 否 |
| `-32020` | `ATTACHMENT_INVALID` | 类型/尺寸/哈希失败 | 否 |
| `-32021` | `ATTACHMENT_INCOMPLETE` | 上传未完成 | 是 |
| `-32022` | `AGENT_RESTARTED` | 进程重启导致 turn 不确定 | 否 |
| `-32023` | `DEVICE_NOT_FOUND` | 设备记录不存在或已清除 | 否 |
| `-32024` | `RATE_LIMITED` | 请求限流 | 是 |
| `-32025` | `PAIRING_FAILED` | 配对令牌无效或已使用 | 否 |
| `-32026` | `PAIRING_TOKEN_EXPIRED` | 配对令牌过期 | 否 |
| `-32000` | `INTERNAL` | 未分类服务端错误 | 是（一次） |

错误 `data` 可包含 `requestId`、`field`、`currentRevision`、`retryAfterMs`；不得包含密钥或文件内容。

## 13. 版本与兼容

1. `2.0.0` 为大版本；`connection/initialize` 必须精确匹配，否则返回 `PROTOCOL_MISMATCH`。
2. 新增可选字段属于小版本；客户端必须忽略未知字段。
3. 删除/改名/类型变更属于大版本。
4. Host 必须同时公布 `capabilities`；客户端不能通过 `METHOD_NOT_FOUND` 才推断核心能力。
5. 旧 v1 Host 不满足本契约；iOS 必须依据子协议或握手失败给出明确升级提示。
6. Host 记录、Keychain account 与 iOS SQLite 复合键必须包含协议大版本；v1 与 v2 Host 不得共享事件游标、缓存主键或设备令牌。
7. 仅当正常停机检查点与已落盘事件尾的 `epoch`、`sequence` 完全相符，且没有遗留活跃 turn 时，Host 才能沿用 `epoch`。否则更换 `epoch` 并要求客户端重新获取快照；未完成 turn 先确认/终止旧进程组。能证明已停止且未产生后续输出时标记 `interrupted`，否则标记 `uncertain` 并带 `settledReason:"agent_restarted_unconfirmed"`；不得自动续跑。
8. Host 不持久化 provider API key。`create/update/seed` 只校验密钥。需要密钥的服务要求 `turn/start` 同时携带临时 `apiKey` 和 `providerBinding`，缺少密钥返回 `PROVIDER_SECRET_MISSING`。服务端和客户端需配套升级。Host 保留 `initialize.capabilities.providerClientKeys=true`。启动时清理遗留的 `data/providers/secrets/`，日志只记录清理数量。
9. 幂等 `context.idempotencyKey` 的 digest 对 `apiKey`（含嵌套）脱敏后再哈希；不同密钥、其余参数相同的重试视为同一请求。升级前已写入的旧 digest 不做回写清洗（无法还原），只保证新写入不再含密钥派生值。

## 14. 验收标准映射

| AC | 操作 / 事件 | 主要验证 |
| --- | --- | --- |
| AC-01 | 全链路 | Ubuntu aarch64 隔离安装 + create/start/events |
| AC-02 | 仓库结构 | `仓库根`、`docs/api` 文件检查 |
| AC-03 | 握手/文档 | `piVersion:1.3.0`、无 v1 兼容声明 |
| AC-04 | `skill/install`、`skill/list`、`turn/start` | 真实本地 Git fixture + reload |
| AC-05 | `skill/install`（directory） | 临时目录安装 + reload |
| AC-06 | `skill/update`、`skill/delete` | 版本目录/指针测试 |
| AC-07 | Skill 错误码 | 不可达/冲突/失败注入 |
| AC-08 | `session/list`、`session/get` | 真实 Pi JSONL 扫描 |
| AC-09 | `turn/start`、事件、`session/attach` | 原版 Pi/Host 双向续写 |
| AC-10 | `project/*`、`session/create`、`turn/start` | 临时项目 E2E |
| AC-11 | `item.delta`、`tool.*` | 流式事件断言 |
| AC-12 | `turn/interrupt` | 确认前后状态与幂等 |
| AC-13 | `provider/create`、`provider/list` | 跨进程重启查询 |
| AC-14 | `provider/update`、`turn/start` | client key 透传与解析快照 |
| AC-15 | `provider/delete` | 删除矩阵（无服务端密钥可清除） |
| AC-16 | provider 视图/日志 | Key canary（响应/日志/幂等文件无密钥） |
| AC-17 | provider 错误码 | 超时/不确定响应 |
| AC-18 | `session/configure`、审批 | ask/auto 行为矩阵 |
| AC-19 | `approval/respond` | allow-once/session/deny |
| AC-20 | `attachment/*`、`turn/start` | JPEG/PNG/WebP 正常路径 |
| AC-21 | `attachment/create`/`complete` | 20 MiB、20 MiB+1、10/11 张 |
| AC-22 | `attachment/read`、image item | 输出读取/保存句柄 |
| AC-23 | `session/delete`、GC | 引用扫描/24 小时保护窗 |
| AC-24 | turn/事件 | 断线后服务器继续执行 |
| AC-25 | cursor/replay/snapshot | 重连补齐与缺口回退 |
| AC-26 | `approval.requested/resolved` | 审批跨重连 |
| AC-27 | SessionManager | 真实 Pi 双向互操作矩阵 |
| AC-28 | writer actor/lease | 外写与 SIGKILL 注入 |
| AC-29 | attachment 状态机 | 崩溃点事务测试 |
| AC-30 | Skill 版本/reload | 运行中固定、新 turn 更新 |
| AC-31 | `device/list`、`connection/revoke` | 双设备撤销与 socket 关闭 |

## 15. 冻结检查清单

- [x] schema 覆盖所有方法和事件；正反 golden fixture 覆盖错误码、18 类事件、幂等 context 与 provider 条件
- [x] 每个写操作都有幂等/确认规则
- [x] 错误码覆盖校验、鉴权、不存在、冲突、资源超限和服务端失败
- [x] 图片与密钥不会泄漏到日志
- [x] provider 密钥不落盘：create/update/seed 只校验、`turn/start` transient、启动清理遗留 secrets、idempotency digest 脱敏
- [x] 原生 Pi 双向互操作与外部写入/SIGKILL 注入有自动化测试计划
- [x] 设备撤销会关闭活跃连接
- [x] Skill 版本目录与逐 turn reload 语义可验证
- [x] v1/v2 协议代际隔离写入验收
- [x] `advisor` 三轮阻塞项已处置；最终自动化契约门禁通过
- [x] 规格 AC-01 至 AC-31 均可映射到操作、事件和测试

