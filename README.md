# singboxgui 插件仓库

存放 GUI.for.SingBox 的插件源码、发布索引与文档，按插件目录管理。

## 插件列表

| 插件 | 版本 | 说明 |
|---|---|---|
| [plugin-domain-best-node](plugins/domain-best-node/README.md) | v2.5.1 | 域名最优节点：按完整域名为每个站点自动选择最优出站；支持直连优先、临时映射、urltest 先行出站、真实资源路径复测、extension_real 真实证据、真实 TTFB 评分与资源域逐步纳管，以及独立 Chrome 扩展的实际体验上报/手动覆盖/本页域名总览/网页吸附悬浮条/页面内完整面板 |

## 自建插件源

GUI 的插件中心可以直接消费本仓库的发布索引：

```text
https://raw.githubusercontent.com/bonaluo/singboxgui/main/plugins.json
```

安装/更新步骤：

1. GUI「插件」页 → 右上角设置（插件源）→ 添加上述 URL；
2. 刷新插件源，在插件中心找到「域名最优节点」，点「添加」；
3. 以后升级：刷新插件源 → 插件详情点「更新」。GUI 会按索引中的 `version/hash` 下载构建产物到 `data/plugins/`。

插件 id 必须以 `plugin-` 开头，否则 GUI 的更新按钮只会重读本地文件，不会访问插件源。

## 目录约定

```
singboxgui/
├─ plugins.json                     # 自建插件源索引（GUI 直接读取）
├─ scripts/
│  └─ release.mjs                   # 计算 hash、更新 plugins.json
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

## 发布流程

1. 修改 `plugins/domain-best-node/src/` 下的源码分片；
2. 运行 `node plugins/domain-best-node/scripts/build.mjs` 生成单文件产物；
3. 运行 `node plugins/domain-best-node/scripts/check.mjs` 做构建校验、语法检查和测试；
4. 运行 `node scripts/release.mjs`，脚本会读取产物版本与 sha256，更新 `plugins.json` 与 `plugins.entry.yaml`；
5. 提交并推送。GUI 端刷新插件源后即可看到新版本。

`plugins.json` 中的 `url` 指向 `main` 分支的构建产物，因此发布前必须先把改动合并到 `main` 并推送。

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
