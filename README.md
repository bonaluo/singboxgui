# singboxgui 插件仓库

存放 GUI.for.SingBox 的插件源码与文档，按插件 id 分目录管理。

## 插件列表

| 插件 | 版本 | 说明 |
|---|---|---|
| [domain-best-node](plugins/domain-best-node/README.md) | v2.4.2 | 域名最优节点：按完整域名为每个站点自动选择最优出站；支持直连优先、临时映射、urltest 先行出站，以及独立 Chrome 扩展的实际体验上报/手动覆盖 |

## 目录约定

```
singboxgui/
├─ plugins/
│  └─ domain-best-node/
│     ├─ README.md
│     ├─ CHANGELOG.md
│     ├─ plugin-domain-best-node.js   # 构建产物，复制到 GUI 的文件
│     ├─ src/                          # 源码分片，日常修改入口
│     ├─ scripts/                      # build.mjs / check.mjs
│     ├─ plugins.entry.yaml
│     └─ tests/
└─ browser-extension/              # 共享浏览器侧（多个插件可接入）
   ├─ README.md
   └─ network-experience.user.js
```

浏览器脚本放在顶层 `browser-extension/`，作为插件体系的**共享网络体验代理**，不隶属某一个插件；它是独立文件，不写入 sing-box 插件源码，也不随插件加载。每个插件自己实现 `/report`、`/state`、`/override` 接口，脚本在 `TARGETS` 里追加目标即可。

## 安装方式

见各插件目录下的 README。通用步骤：

1. 把 `plugin-<id>.js` 复制到 GUI 的 `data/plugins/`。该文件是 `src/` 的构建产物，不要直接修改；改源码后运行 `node scripts/build.mjs`。
2. 把 `plugins.entry.yaml` 追加到 GUI 的 `data/plugins.yaml`（客户端关闭时操作）。
3. 重启客户端；如插件要求，重启内核。

## 注意

- 插件 id 不要以 `plugin-` 开头，否则 GUI 会按 Plugin-Hub 远端插件处理。
- `data/plugins/` 下的是客户端实际加载的副本；本仓库是版本管理源，修改后需要同步。
