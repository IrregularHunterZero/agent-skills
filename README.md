# agent-skills

DSH（DeepSeek Harness）全局配置里由本人维护的部分：全局 skill、自定义插件、以及 `AGENTS.md`。

这是从 `~/.dsh` 直接建立的仓库。**它只跟踪白名单内的内容**，其余一切（凭证、会话、缓存、运行时、profile 依赖）都在 `.gitignore` 里排除。

## 目录

```
AGENTS.md                       全局指令（P-1 表达方式、P0 工作区边界）
skills/                         全局 skill，安装到 ~/.dsh/skills/<name>/
  workspace-path-first/         路径解析与边界判断（P0 细则）
  file-write-ops/               文件写操作：必须用 write / edit / fs_*
  sandbox-outside-ops/          沙箱外读、写、执行（含 reference/）
  temp-file-lifecycle/          临时与过程文件的放置、清理
  skill-authoring/              写 skill 的方法与模板
plugins/
  fs-operator/                  只进回收站的文件工具 + shell 删改守卫
  sandbox-acl-guard/            清理 DSH Windows 沙箱留在工作区目录上的 ACL / Low 完整性标签残留
```

## 安装

- **skills**：把 `skills/<name>/` 复制到 `~/.dsh/skills/`。
- **plugins**：本地目录安装（Web 插件页「添加插件」，或 `dsh plugin add <path>`）。

## 仓库规则

1. **白名单**：`.gitignore` 先忽略全部，再逐条放行 `AGENTS.md`、`README.md`、`skills/`、`plugins/`。
2. **只用 `git add -A`**，禁止 `git add -f`；每次提交前核对 `git status --porcelain`，出现白名单外的路径就停下来修规则。
3. `skills/` 与 `plugins/` 视为公开内容：里面不允许出现密钥、令牌、个人绝对路径。有就是不配当 skill/插件。

## 为什么有这个仓库

工作机被一次 `rmdir /s /q "$p"`（变量展开成 `\`）清空了 D 盘，工作区 skill 全部丢失，靠会话日志才找回。所以：skill 与插件必须版本化，删除必须进回收站，`plugins/fs-operator` 的守卫就是为此加的。
