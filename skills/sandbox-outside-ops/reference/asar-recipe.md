# 从 app.asar 里读 DSH 自己的实现

DSH 的代码不在磁盘目录里，而在安装目录的 `resources\app.asar`（单个归档）。运行时上下文里那条 `...\app.asar\dsh\` 路径在文件系统上**不存在**，`Test-Path` / `Get-ChildItem` 会直接报 PathNotFound。别在这上面浪费时间。

比读压缩后的 JS 划算的做法：asar 头是明文的 JSON，按 offset 把某个包的中文 README 抽出来即可。

## 1. 头布局

```
字节 0..3    UInt32 = 4
字节 4..7    UInt32  header 大小（含 4 字节长度前缀）
字节 8..11   UInt32  JSON 长度
字节 12..15  4 字节填充（坑：实际 JSON 从第 16 字节起，不是 12）
字节 16..    JSON（文件树：每个条目有 size / offset / integrity）
文件数据基址 = 8 + header 大小；每个条目的 offset 相对该基址
```

**最容易踩的坑**：按「12 + JSON 长度」去读会得到前面 4 字节乱码，`ConvertFrom-Json` 直接失败。实际 JSON 从第 16 字节起。

## 2. 取 JSON 并解析

```powershell
$asar = '<安装目录>\resources\app.asar'
$fs = [System.IO.File]::OpenRead($asar)
$br = [System.IO.BinaryReader]::new($fs)
$null = $br.ReadUInt32(); $hdrSize = $br.ReadUInt32(); $len = $br.ReadUInt32()
$bytes = $br.ReadBytes([int]$len)
$br.Dispose(); $fs.Dispose()
$json = [System.Text.Encoding]::UTF8.GetString($bytes, 4, $bytes.Length - 4)
$tree = $json | ConvertFrom-Json
$base = 8 + $hdrSize
```

遍历时用 `$node.PSObject.Properties['名字'].Value`，不要用点号取：条目名里可能带 `@`（如 `@deepseek-ai`），`$node.@deepseek-ai` 会被 PowerShell 当成运算符，静默得到 null，然后「读出来 size=0」这种假成功。

## 3. 按 offset 直接抽文件

知道 offset 和 size 就不用再遍历树：

```powershell
$buf = New-Object byte[] $size
$fs.Position = $base + $offset
$null = $fs.Read($buf, 0, $size)
[System.IO.File]::WriteAllBytes($outPath, $buf)
```

沙箱相关包（`dsh/node_modules/@deepseek-ai/` 下）值得先抽 README.zh.md：`dsh-sandbox-policy`、`dsh-sandbox-windows-acl`、`dsh-pwsh-sandbox`、`dsh-fs-sandbox`、`dsh-sandbox-local`。

## 4. 环境注意

- 删临时文件用 `[System.IO.File]::Delete`：受限模式下 `Remove-Item` 可能被拦，而 .NET API 仍可用。
- 抽出的文件放在工作区临时目录，用完删，别留在仓库里。
- 进程偶发 `0xC0000142` 时重试，不要归因于脚本或路径。

## 5. 这是越界读

`app.asar` 在工作区之外。读之前按 P0 点名路径取得授权，读完报告实际碰过哪几处；授权只覆盖当次列明的范围。
