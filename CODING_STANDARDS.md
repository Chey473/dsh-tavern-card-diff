# Coding Standards

本文件仅收录无法由自动化脚本判定的**判断类审查标准**，供 `/code-review` 的 Standards 轴读取。机械性约束（`git diff --check`、尾空行、`RUNTIME_FILES` 覆盖、公开主题令牌静态校验、前后端标签表对齐）由 `npm run check` 确定性拦截，不在此重复。

## 1. 三视图组件一致性

- 单卡时间线、同卡版本全屏对比（`CompareOverlay`）与两卡工作版对比（`WorkingCompare`）共用同一套差异阅读器（`DiffMode`）、条目变更卡片壳、紧凑设置区、分类折叠头与按需恢复交互。
- 新增或改动展示逻辑时优先复用现有共享组件或抽取小辅助函数，避免按分类（如世界书 vs 脚本/正则/核心字段）硬分叉出平行实现。

## 2. 浏览器单文件入口约束

- `lib/client.js` 由宿主直接注入浏览器且保持零运行时 npm 依赖，不能 `import` Node 端 `.mjs` 模块。
- 避免将同一段格式化或状态管理逻辑复制到多处组件；重复逻辑就地收敛为模块顶部辅助函数或自定义 hook。
- 所有视觉样式仅使用酒馆公开 CSS 自定义属性（`--dsh-tavern-*` / `--dsw-alias-*`）与 `.dsh-tavern-btn`，保持键盘焦点可见与非纯色增删提示。

## 3. 安全与兼容边界

- 严格遵守 [docs/host-api-contract.md](./docs/host-api-contract.md) 中的宿主写卡边界：内置世界书只读展示，零恢复控件、不绕过宿主写卡锁或借整段 `/data` 覆盖绕行。
- 底层历史分片（`log.jsonl`）与索引格式（`SCHEMA_VERSION`）保持零迁移兼容，展示增强优先在查询投影层（`lib/entry-cards.mjs`）完成。
- 两卡对比与恢复预览操作保持严格只读，不产生任何写卡、写历史或提前结算副作用。

## 4. 文档同步

- 新增或调整测试文件、公开 RPC 处理器或存储契约时，同步更新 [docs/technical-notes.md](./docs/technical-notes.md)。
- 对外行为变化同步检查 [README.md](./README.md) 是否仍与实作一致，避免宣称未实测能力。
