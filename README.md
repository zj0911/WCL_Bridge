# WCL_Bridge Mac 自包含版 · 真机验证

本仓库用于在 **GitHub Actions 的 macOS (Apple Silicon / arm64) runner** 上验证
WCL_Bridge Mac 自包含版的核心链路：**内置 darwin-arm64 的 dws 二进制能跑 + 桥能用它在 9080 监听**。

## 目录

```
.github/workflows/mac-validate.yml   # 验证工作流(手动触发)
dws/dws                              # 内置 dws(darwin-arm64, 48MiB)
dws-bridge.js                        # 本地桥
bridge-cache.js / bridge-watch.js /
personal-cache.js / schedule-config.js / write-queue.js
config.html
tampermonkey-*.user.js               # 三个浏览器脚本
```

> 本仓库未包含 `node` 二进制：GitHub 单文件上限 100MiB，而 macOS 版 node 约 108MiB 会超限。
> 验证时直接用 runner 自带/`setup-node` 提供的 node 跑桥,重点验证的是 **dws 自包含二进制 + 桥**。

## 怎么跑

1. 进入仓库 **Actions** 页。
2. 左侧选中 `mac-selfcontained-validate`。
3. **Run workflow** → 等一下,看结果。
   - 全绿 = 内置 dws + 桥真机验证通过。
   - 红叉 = 点开该步看报错。

## 验证了什么

| 步骤 | 内容 | 意义 |
|---|---|---|
| 架构 | `uname -m` 应为 arm64 | 确认跑在 Apple Silicon |
| 内置 dws | `./dws/dws --version` | 自带 48MiB dws 在 Mac 能真跑 |
| 桥监听 | 起桥后 `curl http://127.0.0.1:9080/health` | 桥是否真在 9080 被连接 |

> `dws auth login` 扫码登录 CI 无法自动验,需同事真机走一次。