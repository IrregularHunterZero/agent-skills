---
name: sandbox-outside-ops
description: "在工作区（沙箱）之外读、写或执行时使用；不用于工作区内操作。"
metadata:
  priority: P1
  level: user-global
---

# 沙箱外操作

> 技术沙箱只锁「写」，不锁「读」和「执行」。读直接读，执行与写都要先问，执行不需要申请沙箱越界。

## 1. 先分类

1. **读**：圈外非敏感文件直接读，不需要授权，也不需要申请沙箱越界；敏感文件先问。
2. **执行**：先说明程序、参数与预期副作用（GUI / 引擎程序可能写 `%APPDATA%`、`%LOCALAPPDATA%`）；用户当次明确同意后执行，不需要申请沙箱越界。
3. **写**：先向用户点名路径与操作、得到明确同意；圈外写没有对应工具权限，工具拒绝时停下说明，让用户选一条点名命令或自行处理。

## 2. 授权与越界

- 一次口头授权只覆盖当次列明的路径与动作；路径或操作变了重新确认。
- 沙箱可能被关闭（`danger-full-access`）：此时没有技术闸，P0 边界仍是唯一闸门，分类与授权要求不变。
- 只有写操作被沙箱拦截、且确实需要越界时，才说明升权三件：哪一档、为什么这一档够、副作用会碰哪里。典型副作用：GUI / 引擎类程序启动时会写 `%APPDATA%`、`%LOCALAPPDATA%`、着色器缓存。
- 升不了权：说明缺什么，换一个不越界的做法或请用户处理；不反复重试同一请求。
- 不因「读或执行可能被拦」提前申请越界——沙箱不锁这两件事。

## 3. 执行细节

1. 进程没起来（`0xC0000142`，有符号 `-1073741502`）→ 原样重试，把重试压进一条命令：

```powershell
$tries = 5
for ($i = 1; $i -le $tries; $i++) {
    & <exe> <args>
    if ($LASTEXITCODE -ne -1073741502 -and $LASTEXITCODE -ne 3221225794) { break }
    Start-Sleep -Milliseconds 400
}
```

2. 其他非零退出码不重试，先读输出判断有没有副作用。
3. 输出带 `[sandbox: file access denied]` / `SANDBOX_UNAVAILABLE` / `sandbox: { denied: true }` → 策略拒绝，按拒绝处理。
4. 进程活着、只是日志里有写缓存报错 → 通常是噪音。

## 4. 对外发送

发邮件 / 消息、上传、发布、提交 PR 或 issue → 先问用户，说明收件人与内容，不因「只是发出去」而跳过。

## 5. 沙箱词汇

`@deepseek-ai/dsh-sandbox-policy` 的配置只有三个字段：

| 字段 | 含义 |
| --- | --- |
| `mode` | `read-only` / `workspace-write` / `danger-full-access`，会话级可运行时切换 |
| `workspaceRoot` | 无会话 cwd 时的回退根 |
| `additionalWritableRoots` | `workspace-write` 下额外允许**写**的绝对目录；只给写，不给执行 |

不存在：可执行白名单、读侧限制、网络 / 进程策略。文档原话：「`SandboxMode` 管控文件操作；网络和进程策略不在其词汇中」。

Windows 后端（`dsh-sandbox-windows-acl`）：调用者令牌复制成 `WRITE_RESTRICTED` + 降级 Low 完整性；restricting 列表 = 登录 SID + Everyone + 工作区 SID + 会话私有临时 SID；spawn 前 `TMP`/`TEMP` 重写到私有临时目录；读侧不受限。

## 6. 参考

- `reference/boundary-model.md` —— 两层门为什么长这样、沙箱到底买了什么、为什么「知道方法」不构成许可。
- `reference/asar-recipe.md` —— 要查 DSH 自己的策略实现时，怎么从 `app.asar` 里把 README 抽出来。
- `reference/incident-2026-11.md` —— 一次误判 + 误升权的完整复盘，含时间线。

## 7. 自检

1. 这次动作是读、执行还是写？对应 §1 的哪一条？
2. 写操作前问了吗？路径或操作有变化吗？
3. 重试只发生在「进程没起来」时吗？
