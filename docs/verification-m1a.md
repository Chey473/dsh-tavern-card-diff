# M1a 接收和双插件共存验收

2026-12-16，独立插件 0.3.0，运行代码 `08d263d`，制卡工坊 `893f206`。协议 1，存储格式 2。两种启动顺序均通过。验证产物未发布。

## 范围和来源

接收前 `50f0d44` 是冻结提交 `fd7c32a` 的祖先。只从独立检出取回对象，快进到 `f268c48`，保留 7 个提交及合并关系。冻结后的变化只有 UI 竞态测试改用原生 Promise。

`619e8bb` 固定工坊来源。用 Git 对象逐份比对 [冻结清单](../scripts/history-handoff.json) 和 [当前 12 份原件](../scripts/history-source.json)，11 份相同，只有 [history-core.mjs](../lib/history-core.mjs) 增加 `relocateHistoryPath` 导出和空行。MIT 不变。两个 ZIP 中的原件均核对 SHA-256。独立端没有新增运行时依赖。单向更新见 [技术说明](technical-notes.md#同步共享历史)。

## 回归与安装器

- Node 24.19.0。执行 `npm run check`、暂存空白检查、`npm test` 和 `npm run test:fast`。串行 Node 测试两组共 110/110（6 + 104），失败、取消、跳过、待办均为 0。另有 30 组自定义输出共 256 项通过。独立脚本按退出状态核对，避免重复计数。并发 52/52 文件通过。
- 全量回归覆盖采集、回放、保留与压缩、故障补写、孤立历史、来源推断、分页与体积限制、三视图阅读器、Markdown 与复制、两卡快速和智能比较、手动改绑、单项与批量条件恢复、内置世界书只读。没有移除或暂缓既有入口。独立书编辑和恢复仍在工坊。
- `npm run pack` 后运行 `node scripts/verify-zip.mjs`。Tavern 3.5.0 安装器解析、清单、解包入口导入和扫描通过，共 20 项、670920 字节。按验收工作树重建与成品逐字节一致。ZIP 摘要见 [结果](m1a-evidence/results.json)。另在不含同级工坊的全新检出通过离线校验，临时副本单改 `lib/text.mjs` 后校验按预期点名失败。

## 真实宿主

使用 Windows DSH 桌面 CLI、临时主目录、最小 Tavern 配置和回环随机端口，核对进程和监听端口。两个最终 ZIP 解到临时插件目录，由真实宿主生成守卫并加载。使用临时 Chrome 会话，页面请求仅允许该实例。仅用合成卡和独立书。测试观察插件只读进程内共享会话、成员、领导者、只读标志和回放结果，输出到临时主目录。实例结束后清理。没有在日常实例安装或导入数据。

[五个场景的脱敏结果](m1a-evidence/results.json) 汇集同一对包的两批通过记录。前一批取冲突、高版本和工坊优先，后一批取独立端优先及浏览器流程。早期脚本把预置书放进要求空书库的场景，现已分离。其他脚本修正包括原字节创建高版本样本、提供版本字段和复用宿主已有的“开始”标签。所列结果均取自修正后成功的对应场景。

| 操作 | 实测结果 |
| --- | --- |
| 先停用第二个包，等首包激活后启用第二个 | 两个顺序均只见一个就绪会话。协议均为 1，先加载的成员保持领导权。 |
| 旧索引 v1 和旧分片迁移 | 新索引 v2，原分片字节相同，旧索引和旧分片清除。另置异内容同名分片时独立端拒绝激活，两份源文件及冲突目标不变，未发布新索引。 |
| 共存修改合成独立书，停用领导者再写一次 | 真实宿主撤销原成员后仅剩另一方并接管。两个方向均从 1 条增至 2 条，序号唯一。重启后能回放两条，原分片无变化。 |
| Chrome 158 工坊流程 | 完成 48 个取证动作。人物卡及专属书各有 4 条确认增量，分别包含 1 次恢复，每个目标内事务号唯一。核对[标注、隐藏再显示](m1a-evidence/history-note.png)、[书条目恢复预览](m1a-evidence/history-book-restore.png)、恢复后工作版与原日志前缀。 |
| 同页打开独立端 | 工坊显示一次共存提示，关闭后刷新并切到独立面板，轮询后未复现。手选基线 0 后等待 2.4 秒，仍能打开 [#0 到 #6 全屏对比](m1a-evidence/diff-toolbar.png)，六按钮中心最大高度差 0.0078125 CSS 像素。版本号含基线等记录，和确认增量条数分开计算。 |
| 卸载独立端后重启工坊 | 进程重启后人物卡和独立书可回放，索引仍有“灯塔初稿”，已有分片逐字节不变。 |
| 预置 schema 99 再加载两端 | 共享存储只读。旧分片、旧索引、新分片、新索引四处逐字节未变。 |

这里的卸载指通过 Tavern 停用标记触发运行中卸载，已核对实际成员退出和接管写入。未测试删除插件目录或在日常环境升级。宽窄布局、复制反馈、延迟响应与换卡重置另由 [M1a 界面套件](../test/m1a-ui.test.mjs) 覆盖。

## 审查处置

- 规范及维护性审查发现六套测试漏登记，现已补齐。亲自复现重复开场白由两条变为一条时旧恢复逻辑误认身份。新增回归先失败，`08d263d` 复用工坊定位，保留独立 RPC 字段并取消定位失败后的旧下标读取，随后全量通过。
- 需求审查提出独立端缺少事件订阅。核对工坊 `src/host/write-coordinator.mjs` 的 `history.record(envelope)` 和 `src/host/workshop-history.mjs` 的 `session.run`、`store.ingest`，确认事务直接进入同一存储。真实两端已读到共享记录，维持一个事件入口。
- 另核对冻结与当前摘要不同的原因。原始清单摘要固定，当前清单跟随工坊提交更新。离线门禁以提交进本仓的当前清单为信任起点，能查单边漂移。源提交与内容的对应关系在同步及审查时核实。若有人同时改动清单和副本，仅靠离线校验无法证明上游来源。

## 回滚

接收前的主备份已通过完整历史校验、独立裸仓克隆和 `git fsck --full`。两个原始分支头分别为 `50f0d44` 和 `119d811`。原仓的 5 条 stash 顺序及对象号均未变。普通 `--all` 备份仅收录栈顶引用，裸克隆中该对象没有分支指向。另建的补充备份将所有 5 条分别保存为 `saved-0` 到 `saved-4`，按从新到旧排列。已独立克隆、核对全部对象号并通过完整性检查。两份备份都不含工作区未跟踪文件或本地 Git 配置。

从原仓根目录执行以下命令，在新的空目录核对旧版及指定 stash。仅在需要恢复改动时，才对选中的引用使用 `git stash apply`。

```sh
BUNDLE=$(git rev-parse --absolute-git-dir)/m1a-pre-50f0d44.bundle
STASH_BUNDLE=$(git rev-parse --absolute-git-dir)/m1a-stashes-50f0d44.bundle
git bundle verify "$BUNDLE"
git bundle verify "$STASH_BUNDLE"
git clone -b dev "$BUNDLE" "${EMPTY_DIRECTORY:?请指定新的恢复目录}"
git -C "$EMPTY_DIRECTORY" fetch --no-tags "$STASH_BUNDLE" 'refs/heads/saved-*:refs/backup/saved-*'
git -C "$EMPTY_DIRECTORY" stash show --stat refs/backup/saved-0
```

| 本地备份 | SHA-256 |
| --- | --- |
| 主备份 | `14eec7a2c81957f79ba0045c66e1dd8b8ed3e51a83d4acca4b906e6ddaba8c67` |
| 暂存记录 | `ebbb2157775e295e259baf0aff35f4019d3f98afde10f02f08c9e7032faf9f50` |

若仅撤销本次适配和同步，在单独检出中先还原 `08d263d` 再还原 `619e8bb`，并重新测试打包。

数据回退须先停用两个插件并退出宿主，保全当前数据根，再恢复与旧插件配套的升级前完整备份，包括旧分片目录和旧插件索引。普通酒馆导出不包含共享历史。Git 备份不能恢复用户数据。同一数据根仅允许一个宿主进程写入，索引变化检测不能替代跨进程互斥。

## 后续修复验收（2026-12-19）

本次修复先在 card-diff 的 dev 工作树验证实际旧目录位于数据根上两级、角色卡改名后目标已先建立初始基线导致续链入口消失，以及自动空首采清理和对共享元数据的安全保留判断。工坊仓库保持只读，两个共享核心文件以 `pendingSync` 记录候选摘要，待工坊唯一维护源接收后再清除该标记。

- `lib/card-diff-adapter.mjs` 按 `dataRoot/card-diff`、上一级和上两级依次探测。空目录不触发迁移，显式私有 `config.dataDir` 仍保持隔离。改名续链只接受唯一身份、源有增量、目标满足完整安全空首采谓词的情况，并在判断前冲刷旧卡观察窗口。目标已有独立历史、损坏/待写/带元数据、源仅有基线或出现重复身份时保留原链。
- `npm run check` 通过，包含共享核心来源摘要、许可、协议、回放和运行时清单校验。晚到迁移代码提交为 `ae71f25157f5de38c8fcd780de2ac194e7f8549f`。来源基线仍是工坊提交 `893f206a066c5e51118d293c549e5d440fdd0208`，候选修改由 `scripts/history-source.json.pendingSync` 明确标记，未宣称已进入工坊。
- `node test/m1a-migration.test.mjs` 晚到迁移定向回归通过，覆盖已有索引、混合冲突、仅冲突不冻结和迁移清单恢复。串行 `npm test` 为 Node 测试 111/111，失败、取消、跳过和待办均为 0。并发 `npm run test:fast` 为 53/53 文件通过。测试还覆盖安全空首采删除、目录回收和元数据保源。
- `npm run pack && node scripts/verify-zip.mjs` 通过。当前包由 Tavern 3.5.0 识别为 0.3.0，含 21 个条目，ZIP SHA-256 为 `69ea6462e56c08faeab7d21cee120f16e6166ff77fe91abdf844805da9adda0a`。
- 之前 M1a 的真实 DSH + Tavern 隔离证据仍保存在 `.tmp/m1a/proof-1797667224615598800/result.json`，使用合成数据和临时主目录完成 48 个交互动作，覆盖人物卡/独立世界书历史、共享核心的标注/隐藏恢复、共存提示单次领取、卸载接管、重启回放和原始分片字节不变。此次空历史清理改动已由定向/全量测试覆盖，尚未重新跑完整真实浏览器矩阵。
- 浏览器验收副本最初漏传 `cardTools` 字段，导致在产品交互前抛出 `KeyError`。只在本仓忽略目录的 `.tmp/m1a/verify.py` 补齐该字段后重跑通过，未修改制卡工坊仓库，也未把这项修正当作产品代码。

时间线“删除单条”的原有规格由工坊 ADR 定义为元数据层隐藏/取消隐藏，原始 JSONL 不改写。card-diff 通过 `card-diff:annotate` 与 `card-diff:set-hidden` 接入共享核心，并在当前卡时间线提供标注、隐藏和显示隐藏项入口。全库检索只筛选索引中的每卡最近 5 条摘要，不重放完整 JSONL。空历史清理只物理删除自动 first-capture 空首采，含正文增量、待写、损坏、丢弃、标注或隐藏元数据的历史会跳过。

已有 `card-history/index.json` 时，晚到的旧布局分片仍会逐文件校验。目标缺失或与目标字节相同的 `history/<分片>/log.jsonl` 可继续迁移并清理源文件，同名不同内容的源文件与目标文件都保留，其他无冲突分片继续迁移。只有冲突时不冻结当前索引，状态保持可用并提示冲突。中断留下的迁移清单可在下次启动恢复。旧 `settings.json` 和未知文件不在晚到分片清单内，按保源策略保留。此次没有重新跑完整真实浏览器矩阵，仍未覆盖 Electron 桌面宿主、大卡性能基准和断电时刻注入。若需撤销本次修复，在独立检出中回退本次代码提交和文档提交，再按本文件的 Git bundle 回滚入口重新验证，不要直接删除用户的 `card-history/`。

### 晚到迁移启动修复（2026-12-19）

现场安装的 0.3.0 在注册 `card-diff:overview` 前失败，入口状态记录为“历史迁移未完成，已停止写入。旧索引清理前复核失败”。根因是已有 `card-history/index.json` 时的晚到迁移清单把 `oldIndexDigest` 设为 `null`，但清理函数仍无条件检查数据根下未纳入清单的旧插件索引，导致 Tavern 子插件启动中止。

本次修复只在 `oldIndexDigest` 有值时校验并删除旧索引。未纳入清单的旧索引继续保留，已纳入清单的索引仍逐字节 SHA-256 复核。新增回归覆盖“已有共享索引 + 晚到旧分片 + 未纳入清单的旧索引”，验证新索引可用、旧分片迁移、旧索引保源和 marker 清理。隔离副本重放通过，未写入用户原始数据。

当前 ZIP、测试和门禁结果以本次提交为准。安装新 ZIP 后必须完整重启 Tavern/DSH，让 `.tavern-entry.mjs` 重新执行。旧 `settings.json`、未知文件或未纳入本次清单的旧分片仍按保源策略保留，需后续由工坊共享迁移规则处理。

### 接收共享核心更新（2026-12-20）

本次按工坊 Git 对象范围 `c61ef05..97e5f35` 逐文件接收，未 cherry-pick 工坊提交，也未修改工坊工作树。来源固定为工坊提交 `97e5f35b5926a954b5af6785c8f9f5e138a42eb4`，同步账本记录 13 项共享原件，包含 MIT 许可证和新增 `lib/observation-cache.mjs`。`scripts/history-handoff.json` 的原始 M1a 摘要保持不变。

- 接收共享核心：`lib/history-migration.mjs`、`lib/history-resources.mjs`、`lib/history-runtime.mjs`、`lib/store.mjs`、`lib/observation-cache.mjs`。`lib/store.mjs` 保持来源提交的预算维护语义，预算超限提示由 card-diff 的 `overview` 适配层补到首屏，避免修改共享核心。
- 接收共享测试：新增 `test/shared-m1a-migration.test.mjs`、`test/shared-resource-tracker.test.mjs`、`test/shared-store-core.test.mjs`、`test/shared-history-performance.test.mjs`，共 16 项通过。最后一个依赖工坊专属写协调器和插件数据模块的测试没有复制，避免把宿主专属契约冒充 card-diff 覆盖。
- 接收共享规则：README 的旧目录探测、晚到迁移保源、空首采清理、世界书首读观测、懒读和预算规则已同步。工坊 ADR、`src/host` 适配和性能基准未接收。card-diff 的 Tavern RPC、客户端 UI、`lib/card-diff-adapter.mjs`、同步账本及安装证据均保留。
- 适配层补回独立插件能力：共享 tracker 仍遵守“世界书首读只更新观测”，card-diff 只在独立插件已有观察且正文真实变化时补建首采基线并记录增量，避免首个真实变化丢失。

本次验证在当前提交上执行 `npm run check`、`npm test`、`npm run test:fast`、`npm run pack` 和 `node scripts/verify-zip.mjs`。真实 DSH + Tavern 双插件浏览器矩阵沿用前述隔离证据，本次没有重新执行。工作区只使用合成测试数据，工坊保持只读。若需回滚，仅回退本次接收提交并按本文件 Git bundle 入口重新验包，禁止直接删除用户的 `card-history/`。
