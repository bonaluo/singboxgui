# singboxgui 插件仓库

存放 GUI.for.SingBox 的插件源码、发布索引与文档，按插件目录管理。

## 插件列表

| 插件 | 版本 | 说明 |
|---|---|---|
| [plugin-domain-best-node](plugins/domain-best-node/README.md) | v2.5.2 | 域名最优节点：按完整域名为每个站点自动选择最优出站；支持直连优先、临时映射、urltest 先行出站、真实资源路径复测、extension_real 真实证据、真实 TTFB 评分与资源域逐步纳管，以及独立 Chrome 扩展的实际体验上报/手动覆盖/本页域名总览/网页吸附悬浮条/页面内完整面板 |

## 自建插件源

### GitHub 公开源

GUI 的插件中心可以直接消费本仓库的发布索引：

```text
https://raw.githubusercontent.com/bonaluo/singboxgui/main/plugins.json
```

安装/更新步骤：

1. GUI「插件」页 → 右上角设置（插件源）→ 添加上述 URL；
2. 刷新插件源，在插件中心找到「域名最优节点」，点「添加」；
3. 以后升级：刷新插件源 → 插件详情点「更新」。GUI 会按索引中的 `version/hash` 下载构建产物到 `data/plugins/`。

插件 id 必须以 `plugin-` 开头，否则 GUI 的更新按钮只会重读本地文件，不会访问插件源。

### Gitea 内网源（先验证，再发 GitHub）

本机插件中心使用 Gitea 索引，避免 GitHub raw 的网络波动与 CDN 缓存：

```text
https://gitea.asus.internal/bonaluo/singboxgui/raw/branch/main/plugins.gitea.json
```

仓库里有两份索引，内容相同、只有产物地址不同：

| 索引 | 产物地址 | 用途 |
|---|---|---|
| `plugins.json` | GitHub raw | GitHub 公开用户 |
| `plugins.gitea.json` | Gitea raw | 本机/局域网插件中心 |

**首次从 GitHub 源切换到 Gitea 源**（必须做一次，否则次版本更新仍会去 GitHub 下载）：

1. 完全退出 GUI（托盘右键 → 退出；只关窗口不会退出进程）。
2. 把 GUI 插件源里 `bonaluo` 的地址改成上面的 Gitea 索引 URL。
3. 把 `data/plugins.yaml` 中 `plugin-domain-best-node` 的 `url` 改成：
   ```text
   https://gitea.asus.internal/bonaluo/singboxgui/raw/branch/main/plugins/domain-best-node/plugin-domain-best-node.js
   ```
4. 启动 GUI → 插件中心刷新插件源 → 插件详情点「更新」。

> 原因：GUI 对次版本/补丁版本更新只采纳新索引的 `version/hash`，不会替换已安装条目里的 `url`；只有主版本变化才会替换整个条目。所以切换源后必须手动改一次已安装条目的 `url`。

> Gitea 仓库必须是公开仓库（至少允许匿名读取），否则 GUI 无法下载索引和产物。`plugins.gitea.json` 会随公开仓库发布，内含 `gitea.asus.internal` 内网地址；如果不想暴露，可改为只在 Gitea 的专用分支维护该文件。

> GUI 通过 HTTPS 访问 Gitea 时，需要把 `gitea.crt` 导入 Windows「当前用户 → 受信任的根证书颁发机构」，否则 Go 的 HTTP 客户端会报证书错误。

## 目录约定

```
singboxgui/
├─ plugins.json                     # GitHub 公开插件源索引（GUI 直接读取）
├─ plugins.gitea.json               # Gitea 内网插件源索引（产物地址指向 Gitea）
├─ scripts/
│  ├─ release-config.mjs            # GitHub/Gitea 地址与索引生成常量
│  ├─ release.mjs                   # 计算 hash、更新两份索引
│  └─ publish.mjs                   # 构建 → 推 Gitea → 校验 → 推 GitHub
├─ plugins/
│  └─ domain-best-node/             # 插件源码目录（目录名不必等于插件 id）
│     ├─ README.md
│     ├─ CHANGELOG.md
│     ├─ plugin-domain-best-node.js # 构建产物（发布/复制到 GUI 的文件）
│     ├─ src/                       # 源码分片，日常修改入口
│     ├─ scripts/                   # build.mjs / check.mjs
│     ├─ plugins.entry.yaml         # 与 plugins.json 同步的条目（手动安装参考）
│     └─ tests/
└─ browser-extension/               # 共享 Chrome 扩展（多个插件可接入）
   ├─ README.md
   ├─ manifest.json
   ├─ background.js
   ├─ content.js                    # 页面数据采集
   ├─ dock.js                       # 网页边缘吸附悬浮条
   ├─ panel.js                      # 页面内完整面板
   ├─ menu.html / menu.js / menu.css # 扩展图标菜单
   └─ options.html / options.js / options.css  # 设置
```

## 发布流程（Gitea 优先）

1. 修改 `plugins/domain-best-node/src/` 下的源码分片；
2. 运行 `node scripts/publish.mjs`：
   - 构建产物并运行插件测试、`check.mjs`（语法、宿主加载冒烟）与扩展测试；
   - 生成 `plugins.json`（GitHub 源）与 `plugins.gitea.json`（Gitea 源），并校验两份索引；
   - 提交发布产物；
   - 推送到 Gitea `main`；
   - 从 Gitea 拉取索引与产物，核对 `version/hash/sha256`；
   - 暂停，等你在 GUI 插件中心刷新并确认更新成功；
   - 按 Enter 后推送 GitHub `main`。
3. 只想更新索引、不推送时：`node scripts/release.mjs`。

常用选项：

- `--yes`：跳过 GUI 人工确认，校验通过后直接推 GitHub；
- `--dry-run`：只打印发布计划；
- `--skip-build`：跳过构建/测试（仍生成索引）；
- `--allow-dirty`：允许发布产物以外有未提交改动（那些改动不会被提交）。

Gitea 地址默认 `https://gitea.asus.internal`，可用 `GITEA_ORIGIN` 覆盖。两份索引中的产物地址都指向 `main`，所以发布前必须先提交并推送对应分支。

## 手动安装（备用）

插件源不可用时，可以手动安装：

1. 把 `plugin-<id>.js` 复制到 GUI 的 `data/plugins/`；
2. 在客户端**完全退出**时，把 `plugins.entry.yaml` 的条目合并到 `data/plugins.yaml`（按 `id` 替换，不要重复追加）；
3. 重启客户端；如插件要求，重启内核。

注意：关闭 GUI 窗口不等于退出进程（`exitOnClose` 为 false 时只是隐藏到托盘）。GUI 运行期间会把内存中的插件列表整文件写回 `plugins.yaml`，外部修改会被覆盖。

## 注意

- 插件 id 必须以 `plugin-` 开头，GUI 才会按插件源条目处理更新；
- `data/plugins/` 下的是客户端实际加载的副本；本仓库是版本管理源，修改后需要发布或同步；
- 从旧 id `domain-best-node` 迁移到 `plugin-domain-best-node` 时，请先阅读插件 README 的迁移章节，避免两套注入并存。
