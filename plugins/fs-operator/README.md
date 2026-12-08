# fs-operator · 文件操作器

给 agent 一套受控的文件操作工具，替代命令行里的 `rm` / `mv` / `cp` / `del` / `Remove-Item`。
命令行删改的问题不是「命令本身错」，而是**执行前没人核对最终路径**：变量展开成空串、通配符命中范围比预期大、相对路径算错目录，命令照样跑完。这类事故已经反复发生（Gemini CLI 删光项目文件、Claude Code `terraform destroy` 清掉生产环境、Replit 删除生产库等）。本插件把「一个源、一个目标、先算清影响、删只进回收站」固化成工具契约。

## 新增能力

| 工具 | 作用 |
|---|---|
| `fs_list` | 列目录：每个条目的类型（文件 / 目录 / 符号链接）与字节数 |
| `fs_stat` | 查一个路径：是文件还是目录、大小、目录的直接子项数、修改时间 |
| `fs_hash` | 流式计算文件摘要（默认 sha256，可 sha1 / md5） |
| `fs_mkdir` | 建目录；`recursive` 可建多级 |
| `fs_move` | 移动文件/目录；目标可写新路径，也可写一个已存在的目录（移入其中） |
| `fs_rename` | 原地改名；`name` 只能是单个文件名，不接受路径 |
| `fs_copy` | 递归复制文件/目录，不跟随符号链接，源不会被改动 |
| `fs_delete` | **只把目标移入系统回收站**，不做永久删除 |

八个工具都是结构化参数，不做 shell 展开、不接通配符，每次只处理一个显式路径。`fs_list`、`fs_stat`、`fs_hash` 只读，不受写围栏限制；写入类工具按会话沙盒策略校验。

## 安全规则

1. **删除只进回收站。** 优先用 Electron 的 `shell.trashItem`（在桌面宿主内无需子进程）；不可用时 Windows 走 `Microsoft.VisualBasic.FileIO.FileSystem` 的 `SendToRecycleBin`，macOS 走 Finder，Linux 走 `gio trash` / `trash-put`。回收站机制不可用时**直接失败，路径原样保留**，绝不主动降级成永久删除。删除后还会核对系统回收站是否**新增了条目**：没有新增时结果里会明确写「可能已被永久删除、不要假定可还原」；回收站读不到时写「无法验证」，不假装成功。
2. **默认覆盖即先回收。** 覆盖已有目标必须显式 `overwrite: true`，且旧目标先被移入回收站，再执行新操作。操作中途失败时，错误信息会说明旧目标已在回收站里。回收站没有新增条目时（系统可能已永久删除），summary 与错误信息都写「未确认」，不会谎称旧目标可还原。
3. **权限跟随会话沙盒策略。** 每次调用都用 `ctx.sandboxPolicy.resolve()` 取本次策略：`read-only` 直接拒绝写入，`workspace-write` 只能写 `workspaceRoot` 与 `additionalWritableRoots`（目标及其父目录按 realpath 校验，防止借链接跳出），`danger-full-access` 取消路径限制。宿主没有该服务时才退回配置项 `confineToWorkingDirectory`。
4. **硬拒绝不受策略影响。** 无论 `danger-full-access` 还是任何配置，都拒绝：工作目录本身、包含工作目录的父目录、盘符根及其直接子项（不允许从盘根级别开始删）、用户主目录、系统目录（`C:\Windows`、`Program Files`、`ProgramData` 等）、各盘 `$Recycle.Bin`、本插件审计目录、符号链接路径。
5. **先算影响再动手。** 先统计条目数与字节数，超过上限（默认 20000 条 / 2 GiB 回收体积）即拒绝，不做「先跑起来再说」。
6. **shell 拦截。** 通过 `ctx.tools.guard()` 拦截 `bash` / `pwsh` 里以删改文件为目的的命令（`rm`、`mv`、`cp`、`del`、`rd`、`Remove-Item`、`Move-Item`、`robocopy`、`git clean` 等，含管道后段），也拦截 `[System.IO.File]::Delete`、`[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory` 这类绕过 verb 匹配的直调 API，并把模型指向 `fs_*` 工具。该拦截是同步、单调的，其他插件的顺序改不回放行。
7. **审计留痕。** 每次操作成功写一行 JSONL 到 `<工作目录>/.dsh/fs-operator/history.jsonl`（含时间、工具、源、目标、条目数、字节数）；覆盖操作另记 `overwrote: true` 与 `recycled` 结论（旧目标是否确认进入回收站），超过 5 MiB 自动轮转为 `history.jsonl.1`。

## 配置

在 `cordis.patch.yml` 里按需覆盖（patch 是整体替换 `config`，需要保留的键要一起写上）：

```yaml
- id: fs-operator
  name: '@local/dsh-fs-operator'
  config:
    confineToWorkingDirectory: true
    blockShellFileOps: true
    shellTools: [bash, pwsh]
    maxEntries: 20000
    maxRecycleBytes: 2147483648
    auditLog: true
```

| 键 | 默认 | 说明 |
|---|---|---|
| `confineToWorkingDirectory` | `true` | 仅在宿主没有 `sandboxPolicy` 服务时的回退围栏；有策略时以策略为准 |
| `blockShellFileOps` | `true` | 是否启用 shell 删改拦截 |
| `shellTools` | `["bash","pwsh"]` | 参与拦截的工具名 |
| `maxEntries` | `20000` | 单次调用允许触及的最大条目数 |
| `maxRecycleBytes` | `2147483648` | 单次回收允许的最大字节数 |
| `auditLog` | `true` | 是否写审计日志 |

## 已知限制

- **系统回收站自身的容量策略不受本插件控制。** Windows 回收站超过该盘配额时可能提示或直接永久删除；`maxRecycleBytes` 只是本插件侧的兜底阈值，不是系统配额。回收站条目校验只能在能读到 `$Recycle.Bin` 时判定，读不到时会报告「未确认」而不是「已确认」。
- 进程被沙箱限制、以受限令牌运行时，Windows 的回收站写入可能失败并退化为永久删除；此时结果里的「未确认」提示就是这种情况的信号。插件在宿主进程内运行，正常不受工作区沙箱限制。
- 不跟随符号链接：源路径本身是符号链接会被拒绝，目录内部的链接按链接复制。
- 跨卷移动不自动降级为「复制 + 删除」，会明确报错并提示改用 `fs_copy` + `fs_delete`。
- 回收站还原需要用户自己在系统回收站里操作，本插件不提供 `restore` 工具。
- macOS 首次使用 Finder 删除会触发系统「自动化」权限询问；未授权时调用失败、路径保留。

## 安装

本地目录安装（Web 插件页「添加插件」或 `plugin_manager` 的 `install_bundle` 指向本目录）：

```text
<workspace>/fs-operator
```

装好后插件列表里出现 **文件操作** / **File operations**，新会话中模型即可看到八个 `fs_*` 工具。卸载或停用该插件后，shell 拦截与这些工具一起消失，命令行恢复原样。
