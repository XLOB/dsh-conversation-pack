# 对话迁移包 · Conversation packs

把一段对话打包成一个 `.dshpack.json` 文件，带到另一台设备解包，即可继续阅读、接着对话，或从它分叉。

Pack one conversation into a single `.dshpack.json` file, carry it to another device, and unpack it there to keep reading it, resume it, or branch from it.

---

## 它解决什么

DeepSeek Harness 的对话日志存在本机（`sessionPersistence`）。本插件提供两条互补的通道：

| 方向 | 工具 | 命令 | 设置页 |
|---|---|---|---|
| 打包 | `conversation_pack_export` | `/pack` | 「打包」按钮（浏览器下载） |
| 解包 | `conversation_pack_import` | `/unpack`（可拖入文件） | 「解包」表单（选择文件上传） |
| 查看 | `conversation_pack_inspect` | — | 会话列表 |
| 列表 | `conversation_pack_list` | — | — |

打包产物是一份自包含 JSON：完整事件日志（消息、工具调用、标题、分支继承前缀）、会话元数据（标题、来源目录、格式版本、事件/消息计数），以及默认内联的图片与文件字节。

解包不会修改任何已有会话，而是**新建**一段持久化会话：分配新 id、通过 `sessionPersistence` 写入日志、把附件重新落到本机附件库并改写引用、再挂到目标工作区上。因此导入后可以直接打开、继续对话，也可以在任意位置 fork 出新分支。

## 安装

三种装法，装的是同一份代码。

**1. 离线 tarball（推荐给内网 / 断网机器）**

`npm pack` 产出的 `*.tgz` 自带全部运行时文件，pnpm 解包即用，不联网、不拉 git、没有依赖：

```text
plugin_manager action=install_bundle target=<绝对路径>/local-dsh-conversation-pack-1.0.0.tgz
```

**2. 从 GitHub 直装**

```text
plugin_manager action=install_bundle target=github:XLOB/dsh-conversation-pack
```

也可以锁定 tag（可复现）：`target=github:XLOB/dsh-conversation-pack#v1.0.0`，或写完整地址 `target=https://github.com/XLOB/dsh-conversation-pack`。

**3. 从本地目录装（开发时）**

```text
plugin_manager action=install_bundle target=<绝对路径>/conversation-pack
```

装完在 设置 → 对话迁移包；或直接对助手说「把这段对话打包」。包名里的 `@local/` 只是作用域约定，安装时按 tarball / git 取包，与 npm registry 无关。

> 若目标机器也改了 hosts / 无法解析 GitHub，走第 1 种装法即可完全绕开网络。

## 包格式（v1）

```jsonc
{
  "format": "dsh-conversation-pack",
  "version": 1,
  "exportedAt": "2026-12-04T13:33:38.000Z",
  "session": {
    "id": "session-…",          // 来源会话
    "title": "…",
    "createdAt": 1764850000000,
    "cwd": "C:\\…",             // 来源工作目录（仅记录，不强制）
    "formatVersion": 3,          // 来源的事件格式版本
    "isSeeded": false,
    "inheritedEventCount": 0,    // 来自分支继承的前缀长度
    "eventCount": 128,
    "messageCount": 42
  },
  "events": [ /* 完整提交日志，seq 从 0 连续 */ ],
  "attachments": {
    "<attachmentId>": {
      "kind": "image" | "file",
      "mediaType": "image/png",  // 仅图片
      "name": "…",
      "bytes": 12345,
      "data": "…base64…"
    }
  }
}
```

解包时会校验：`format`、`version`（不高于本机支持）、`session.id`、事件数组且每条 `events[i].seq === i`（可发现传输截断）。

## 行为细节

- **先落盘再打包**：对活跃会话先 `sessions.flush()`，再通过 `sessionQuery.readSession` 读完整逻辑日志，所以打包到的是持久化历史，而不是浏览器已加载的部分。
- **附件内联**：默认把日志引用的图片/文件按 base64 内联；单个文件超过 24 MiB 或总量超过预算时跳过该附件并写入 `warnings`，日志本身仍然完整。
- **导入重建附件**：`attachments.saveImage` / `saveFile` 重新落盘，并用返回的新引用替换事件里的旧 `attachment`，因此跨设备后图片仍能显示。
- **不继承 agent preset**：preset 名在不同设备上可能不存在，导入统一使用本机默认 preset，避免恢复时解析失败。
- **createdAt 取导入时刻**：让新会话出现在侧边栏顶部；消息自身的时间戳原样保留。
- **模式**：`copy`（默认，不记录父会话）与 `branch`（把来源会话记为 `parentSession`，在谱系里表现为分支）。
- **工作区归属**：目标目录必须已是注册过的工作区，导入后会 `workspace.attachSession()`；若该目录没有工作区，会话仍会写入，但会给出警告。
- **校验**：导入后再次 `readSession` 回读校验，结果里带 `verified`。

## 怎么用

**同一台设备上验证 / 真正换设备：**

1. 打包：设置 → 对话迁移包 → 在某段对话后面点「打包」，浏览器会下载 `.dshpack.json`；或直接说「把这段对话打包」，文件落在工作区的 `conversation-packs/`。
2. 把文件拷到另一台设备（U 盘、网盘、邮件均可，它就是普通 JSON）。
3. 解包：另一台设备上，设置 → 对话迁移包 → 选择文件 → 选目标工作区 → 「解包」；也可以把文件拖进输入框后执行 `/unpack`，或让助手调用 `conversation_pack_import`。
4. 解包后的对话出现在侧边栏顶部，点开即可继续；若要保留「这是从哪分支出来的」关系，导入方式选「作为来源的分支」。

> **分享提醒**：包内是完整原始日志（含系统提示、工具调用与工具输出），不是整理过的摘要。分享给他人前请先确认其中没有敏感内容；只想给可读文本时，用内置的「复制为 Markdown」。

## 限制

- 只迁移会话与附件，不迁移工作区文件、终端、调度任务或凭据。
- 不解包 `dsh-session-*.zip`（内置「导出会话日志」的归档）；两者格式不同，本插件只处理 `.dshpack.json`。
- 浏览器上传路径单次上限 32 MiB；更大的包请用 `conversation_pack_import` 工具（读磁盘文件，上限 64 MiB）。
- 子代理（subagent）会话不随父会话打包。
- 没有删除接口：导入会新增一段会话，撤掉它需要按 harness 自身的会话清理流程处理。

## 服务依赖

`tools`、`commands`、`connection`（宿主），以及 `sessionQuery`、`sessionPersistence`、`workspaces`、`attachments`（按需 `ctx.get`）。缺少连接服务的 profile 不会激活本插件。
