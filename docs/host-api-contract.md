# DSH Tavern 宿主公开接口边界备忘

本备忘汇总本插件实测确认过的 [DSH Tavern](https://github.com/flizzywine/dsh-tavern) 公开插件接口契约与本机校验路径，避免每轮重新反查宿主目录。

## 1. 宿主版本与入口

- 最低要求官方 Tavern 宿主 API **≥ 3**，并具备完整的卡库读取、卡变更通知、插件数据存储与处理器注册接口；版本不足或接口缺失时仅记录警告并零副作用退出（不初始化存储或订阅）。
- 浏览器半边在 `package.json` 的 `exports["./client"]` 指向 `./lib/client.js`，`dsh.client.platform` 必须为 `"web"`，依赖注入 `dsh-tavern-plugin`。

## 2. 传输与写入硬限额

- **`callHost` RPC 限额**：入参序列化 ≤ **256 KB**，返回值序列化 ≤ **4 MB**。长文本与大集合分页必须受字节预算控制，超限值折叠后经 `card-diff:value` 按 64 KB 分块读回。
- **`updateCardRaw` 写入限额**：
  - 单次调用最多 **20 个 JSON Pointer 操作**（超出需整组阻断，不拆批）；
  - 单项 `value` 序列化 ≤ **2 MB**；
  - 接受 `expectedRevision` 条件写，但**外部直接写盘、导入、另存副本不会递增 revision**，因此写前必须重读并核对已审阅值（`expect`）。
- **内置世界书只读边界**：`updateCardRaw` 拒绝指向 `data.character_book` / `data.world_book` 的条目级指针；不绕过宿主卡片锁直写磁盘，也不采用整段 `/data` 覆盖冒充单条恢复。

## 3. 全屏弹层（`ui.openOverlay`）

- 公开调用形态：`ui.openOverlay({ gameId, dismissible: true, render: ({ close }) => ..., onClose })`，返回含 `close()` 的句柄。
- 因不同宿主版本的 `dismissible: true` 不保证统一绑定全局 `Escape` 键，插件侧全屏层（`CompareOverlay` 与 `WorkingCompare`）统一挂载 `useEscapeClose(close)` 兜底：仅在 `!event.defaultPrevented && !event.isComposing && (event.key === 'Escape' || event.key === 'Esc')` 时调用 `close()`，组件卸载时移除监听。

## 4. 本机离线安装包校验路径

- [scripts/verify-zip.mjs](../scripts/verify-zip.mjs) 只读加载本机已安装的 `dsh-tavern-plugin/lib/domain` 校验打包产物，默认路径：
  - `<DSH_HOME>/profiles/tavern/node_modules/dsh-tavern-plugin/lib/domain`
  - 可通过环境变量 `TAVERN_PLUGIN_DIR` 覆盖（如 `<DSH_HOME>/apps/dsh-tavern/node_modules/dsh-tavern-plugin/lib/domain`）。

## 5. 官方权威文档与本机离线参考

遇到宿主公开接口、浏览器侧 `tavernUi`、人物卡写回权限、发布兼容或公开样式令牌疑问时，按以下顺序查证：

1. **本机离线参考（优先，与当前安装的宿主版本严格一致）**：
   - `<DSH_HOME>/apps/dsh-tavern/presets/tavern/skills/tavern-plugin/SKILL.md`
   - 对应分册位于同目录 `references/`：`plugin-api.md`（总览）、`plugin-api-cards.md`（人物卡）、`plugin-api-ui.md`（浏览器侧 `tavernUi`）、`plugin-api-data.md`（数据与媒体）、`plugin-publishing.md`（发布兼容）、`interface-skin.md`（皮肤样式令牌）。
2. **上游官方 Wiki（跨机器或无本机宿主目录时使用）**：

- **功能索引**：<https://github.com/flizzywine/dsh-tavern/wiki/功能索引>
- **插件开发指南**：<https://github.com/flizzywine/dsh-tavern/wiki/插件开发指南>
- **插件接口总览**：<https://github.com/flizzywine/dsh-tavern/wiki/插件开发：接口总览>
- **接口：人物卡、Skill 与演出**：<https://github.com/flizzywine/dsh-tavern/wiki/接口：人物卡、Skill-与演出>
- **接口：浏览器侧 `tavernUi`**（含 `openOverlay`）：<https://github.com/flizzywine/dsh-tavern/wiki/接口：浏览器侧-tavernUi>
- **界面扩展与前后端通信**（`callHost`）：<https://github.com/flizzywine/dsh-tavern/wiki/插件开发：界面扩展与前后端通信>
- **运行模型与数据生命周期**：<https://github.com/flizzywine/dsh-tavern/wiki/插件开发：运行模型与数据生命周期>
- **发布、更新与兼容**：<https://github.com/flizzywine/dsh-tavern/wiki/插件开发：发布、更新与兼容>
- **皮肤规范**（酒馆公开 CSS 样式令牌）：<https://github.com/flizzywine/dsh-tavern/wiki/皮肤开发：皮肤规范>
