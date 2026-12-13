---
name: git-discipline
description: "代码仓里的修改使用；非代码仓不适用。"
metadata:
  priority: P1
  level: user-global
---

# Git 修改纪律
1. 范围：代码仓里的修改；`git add` 不约束，commit 受约束。
2. 直接提交：已验收（有可复现的测试或实测证据）且功能完整（非半成品、无 TODO/FIXME、不靠后续补丁）。
3. 禁止提交：不稳定、修 bug 中途、测试红着；禁止改一下提交一下。
4. 收口：bug 修完并回归通过后一次提交。
5. 提交前 `git status --porcelain` 核对范围。
6. 口径：commit 只在本地；「提交」= 提 MR，「上库」= push，两者均需用户明确要求。
