---
kind: upgrade-guide
description: "同一 Desktop profile 中的侧栏浏览器 tab 现在跨工作区共享持久的网站存储。"
---

# Desktop 侧栏浏览器存储按 profile 划分

[English](guide.md) | 中文

## 变更

Desktop 侧栏浏览器 tab 原先按工作区隔离网站存储，且仅保留在内存中。现在，同一 Desktop profile 的 tab 跨工作区和应用重启共享网站 Cookie 与 Web 存储。其他 profile 与 Desktop 应用自身的浏览器会话仍使用独立存储。Web 侧栏不变。

## 迁移

1. 如果网站仅在旧内存分区中保持登录，请重新登录。升级不会复制该分区的 Cookie 或 Web 存储。
2. 在另一个工作区的侧栏 tab 中访问同一个网站，确认登录状态相同。重启后，网站设为重启后仍有效的 Cookie 和持久 Web 存储会保留。如果不同工作区需要使用同一网站的不同账户，请使用独立的 Desktop profile 或单独的浏览器 profile，不要依赖工作区隔离登录状态。
