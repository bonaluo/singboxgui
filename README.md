# singboxgui 插件仓库

存放 GUI.for.SingBox 的插件源码与文档，按插件 id 分目录管理。

## 插件列表

| 插件 | 版本 | 说明 |
|---|---|---|
| [domain-best-node](plugins/domain-best-node/README.md) | v2.2.0 | 域名最优节点：按完整域名为每个站点自动选择最优境外出站节点；首次连接支持临时映射与 urltest 先行出站 |

## 目录约定

```
singboxgui/
└─ plugins/
   └─ <插件id>/
      ├─ README.md                 # 插件文档
      ├─ CHANGELOG.md              # 变更记录
      ├─ plugin-<插件id>.js        # 插件源码（复制到 GUI 的 data/plugins/）
      └─ plugins.entry.yaml        # 追加到 GUI 的 data/plugins.yaml 的条目
```

## 安装方式

见各插件目录下的 README。通用步骤：

1. 把 `plugin-<id>.js` 复制到 GUI 的 `data/plugins/`。
2. 把 `plugins.entry.yaml` 追加到 GUI 的 `data/plugins.yaml`（客户端关闭时操作）。
3. 重启客户端；如插件要求，重启内核。

## 注意

- 插件 id 不要以 `plugin-` 开头，否则 GUI 会按 Plugin-Hub 远端插件处理。
- `data/plugins/` 下的是客户端实际加载的副本；本仓库是版本管理源，修改后需要同步。
