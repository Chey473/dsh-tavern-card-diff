# AGENTS.md

本仓库是 **[DSH Tavern](https://github.com/flizzywine/dsh-tavern)** 的第三方插件（上游宿主：`https://github.com/flizzywine/dsh-tavern`；本插件远端：`origin` / `Chey473/dsh-tavern-card-diff`）。

## 导航指针

- **领域术语**（写规格、测试命名、界面文案前先读）：[GLOSSARY.md](./GLOSSARY.md)
- **代码审查判断标准**（`/code-review` Standards 轴读取）：[CODING_STANDARDS.md](./CODING_STANDARDS.md)
- **宿主公开接口边界、官方 Wiki 链接与校验路径**（查 `openOverlay` / `updateCardRaw` / `callHost` 限额时先读）：[docs/host-api-contract.md](./docs/host-api-contract.md)
- **RPC 契约、历史存储与测试清单**：[docs/technical-notes.md](./docs/technical-notes.md)
- **两处公开测试接缝**：宿主处理器用 [test/fake-tavern.mjs](./test/fake-tavern.mjs)，浏览器组件用 [test/fake-react.mjs](./test/fake-react.mjs)。

## 常用验证命令

- 快速确定性门禁（提交前必跑）：`npm run check`
- TDD 周期单跑目标套件：`node --test test/<目标>.test.mjs`
- 并发全量回归：`npm run test:fast`（串行官方口径：`npm test`）
- 打包与宿主安装器校验：`npm run pack && node scripts/verify-zip.mjs`

## 仓库边界

- 执行 `git push`、改写远端标签或发布 Release 前，先向用户列出目标远端、分支/标签与摘要并获当场确认。
- 新增 `lib/` 下运行时模块时，同步更新 [scripts/pack.mjs](./scripts/pack.mjs) 的 `RUNTIME_FILES`（由 `npm run check` 强制检验）。
