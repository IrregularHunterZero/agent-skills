---
name: file-write-ops
description: "检查、创建、修改、删除、移动或复制文件时使用；不用于构建运行。"
metadata:
  priority: P1
  level: user-global
---

# 文件操作规范

> 文件操作一律走工具，命令行不用于检查与改动。

## 1. 动作顺序

1. **手段**：文件操作只用 `read`、`write`、`edit`、`fs_list`、`fs_stat`、`fs_hash`、`fs_mkdir`、`fs_move`、`fs_rename`、`fs_copy`、`fs_delete`。任一工具报拒绝或不可用：停下，向用户申请批准，或说明无法执行；不得改用命令行、别名、`cmd /c`、内联脚本或 `[System.IO.File]::Delete` 这类直调 API 绕过。
2. **检查**：列目录用 `fs_list`；判断是文件还是目录、多少字节、何时修改用 `fs_stat`；算 hash 用 `fs_hash`；读内容用 `read`。
3. **建目录**：用 `fs_mkdir`；建多级目录带 `recursive: true`。
4. **改内容**：整文件新建或替换用 `write`（自动创建父目录；覆盖前先 `read` 确认原内容）；局部替换用 `edit`（先读再改）。
5. **删除**：用 `fs_delete`，目标进系统回收站，可还原。
6. **移动 / 改名**：用 `fs_move`（`path` + `destination`）或 `fs_rename`（`path` + `name`，`name` 是单个文件名、不带目录）。覆盖已有目标要显式 `overwrite`，旧目标先进回收站，并在回复里说明。
7. **复制**：用 `fs_copy`。
8. **核对**：删除、覆盖后看 summary 是否写明旧目标去向；没写「进回收站」就当作未确认（可能被永久删除），在回复里标出。

## 2. 允许的命令行

- 只读命令：查进程、端口、网络等工具覆盖不到的读取操作。
- 运行项目自身的构建、测试、生成器：产物由工具自己写出，不由 shell 写。
- 用户当轮点名某条命令与某个文件——只覆盖该命令与该文件，不延伸。

列目录、判断类型、算 hash、建目录都有对应工具，不用命令行；工具不可用时说明限制，请用户决定。

## 3. 禁止项

| 类别 | 命令（含 PowerShell 别名与 cmd 写法） |
| --- | --- |
| 删除 | `rm` `rmdir` `del` `erase` `rd` `unlink` `Remove-Item` `Clear-Content` `shred` `find -delete` `xargs rm` |
| 移动 / 改名 | `mv` `move` `ren` `rename` `Move-Item` `Rename-Item` |
| 复制 / 同步 | `cp` `copy` `xcopy` `robocopy` `Copy-Item` |
| 写入 / 编辑 | `Set-Content` `Add-Content` `Out-File` `Tee-Object` `tee` `sed -i` `perl -pi` `awk -i inplace` `truncate` `dd of=` `patch` |
| 内联脚本代写 | `node -e "…writeFileSync…"`、`python -c "open(…,'w')"`、`php -r` 等一次性脚本里做写 / 删 / 替换 |
| 直调 API | `[System.IO.File]::Delete`、`[System.IO.Directory]::Delete`、`[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile` / `DeleteDirectory`、`[System.IO.File]::Move`、`[System.IO.File]::Copy` |
| 重定向代写 | 用 `>`、`>>` 写或覆盖文件 |

别名不算换手段：PowerShell 里 `rm` `del` `mv` `cp` `ren` 就是对应 cmdlet；拆成管道、用变量拼路径、`cmd /c` 套一层同样禁止。

## 4. 回收站与审计核对

1. 删除与覆盖的 summary 必须给出旧目标去向：`Moved ... to the Recycle Bin` / `The previous ... was moved to the Recycle Bin`。出现 `without a new Recycle Bin entry`、`could not be verified` 或「无法验证」时，回复里要写明可能已永久删除或无法确认，不能假定可还原。
2. 需要独立核对时，读 `<工作区>/.dsh/fs-operator/history.jsonl`（装了 `fs-operator` 时）：删除看 `recycled`，覆盖看 `overwrote` + `recycled`。不要为了数条目去翻系统回收站——那里有与本任务无关的私人文件。
3. 目录的 `entries` 含目录本身：空目录 = `1 entry`，含一个文件的目录 = `2 entries`；报告里与「子项数 = 0」是两个口径，要写明用哪个。

## 5. 自检

1. 出现 §3 的命令了吗？出现 → 换成工具（用户点名的单条命令除外）。
2. 列目录、判断类型、算 hash、建目录，用的是 §1 的工具吗？
3. 被拒绝或工具不可用时，我停手了吗？没有换手段吧？
4. 覆盖或删除后，summary 的回收站结论与 `history.jsonl` 对上了吗？
