---
name: file-write-ops
description: "创建、修改、重命名、删除、移动或复制文件时使用；不用于只读与构建运行。"
metadata:
  priority: P1
  level: user-global
---

# 文件写操作规范

> 所有直接写文件的操作**必须**用工具：`write`、`edit`、`fs_delete`、`fs_move`、`fs_rename`、`fs_copy`。命令行只允许用户点名的单条命令（见 §2）。

## 1. 动作顺序

1. **看目标**：在工作区内 → 直接用工具做；在工作区外 → 先问用户，点名路径与操作，得到同意后再做。`fs_*` 只作用于工作区内：圈外目标会被工具拒绝，此时停下说明边界，让用户选——授权一条点名命令，或用户自己处理；不得自行改用命令行。
2. **改内容**：整文件新建或替换用 `write`（自动创建父目录；覆盖已有文件时同样只回 `Created file`，覆盖前先 `read` 确认原内容）；局部精确替换用 `edit`（先读再改）。
3. **删除**：用 `fs_delete`，目标进系统回收站，可还原。
4. **移动 / 改名**：用 `fs_move`（`path` + `destination`）/ `fs_rename`（`path` + `name`，`name` 是单个文件名、不带目录）；覆盖已有目标要显式 `overwrite`，旧目标先进回收站，并在回复里说明。覆盖后核对 summary 是否写明旧目标去向；没写「进回收站」就当作未确认（可能被永久删除），在回复里标出。
5. **复制**：用 `fs_copy`。
6. **工具缺失**：停下说明缺什么、请用户决定；不退回命令行。

## 2. 允许的命令行

- 只读命令：列目录、读内容、查进程 / 端口。
- 创建目录：`New-Item -ItemType Directory`、`mkdir`（只建目录，不写文件内容）。
- 允许运行项目自身的构建、测试、生成器：产物由工具自己写出，不由 shell 写。
- 用户当轮点名某条命令与某个文件——只覆盖该命令与该文件，不延伸。

判断标准：这条命令会不会改变某个既有文件的存在、内容或位置？会 → 必须用 §1 的工具。

## 3. 禁止项

| 类别 | 命令（含 PowerShell 别名与 cmd 写法） |
| --- | --- |
| 删除 | `rm` `rmdir` `del` `erase` `rd` `unlink` `Remove-Item` `Clear-Content` `shred` `find -delete` `xargs rm` |
| 移动 / 改名 | `mv` `move` `ren` `rename` `Move-Item` `Rename-Item` |
| 复制 / 同步 | `cp` `copy` `xcopy` `robocopy` `Copy-Item` |
| 写入 / 编辑 | `Set-Content` `Add-Content` `Out-File` `Tee-Object` `tee` `sed -i` `perl -pi` `awk -i inplace` `truncate` `dd of=` `patch` |
| 内联脚本代写 | `node -e "…writeFileSync…"`、`python -c "open(…,'w')"`、`php -r` 等一次性脚本里做写 / 删 / 替换 |
| 重定向代写 | 用 `>`、`>>` 写或覆盖文件 |

别名不算换手段：PowerShell 里 `rm` `del` `mv` `cp` `ren` 就是对应 cmdlet；拆成管道、用变量拼路径、`cmd /c` 套一层同样禁止。

## 4. 回收站与审计核对

1. 删除与覆盖的 summary 必须给出旧目标去向：`Moved ... to the Recycle Bin` / `The previous ... was moved to the Recycle Bin`。出现 `without a new Recycle Bin entry`、`could not be verified` 或「无法验证」时，回复里要写明可能已永久删除或无法确认，不能假定可还原。
2. 需要独立核对时，读 `<工作区>/.dsh/fs-operator/history.jsonl`（装了 `fs-operator` 时）：删除看 `recycled`，覆盖看 `overwrote` + `recycled`。不要为了数条目去翻系统回收站——那里有与本任务无关的私人文件。
3. 目录的 `entries` 含目录本身：空目录 = `1 entry`，含一个文件的目录 = `2 entries`；报告里与「子项数 = 0」是两个口径，要写明用哪个。

## 5. 自检

1. 命令里出现 `rm` / `mv` / `cp` / `del` / `Set-Content` / `sed -i` / `>` 了吗？出现 → 换成工具（用户点名的单条命令除外）。
2. 我要动的是文件的存在、内容或位置吗？是 → 用 §1 的工具。
3. 目标在工作区外时，我问了吗？
4. 工具缺失时，我停手问了吗？
5. 覆盖或删除后，summary 的回收站结论与 `history.jsonl` 对上了吗？
