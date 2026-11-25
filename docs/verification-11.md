# 票 11 验收交付（隔离 Tavern 实测）

本文件记录对 `dsh-tavern-card-diff@0.1.0` 做的真实宿主验收。两次实测分别跑在两个隔离 DSH home（工作区 `.tmp` 下，独立 profile 与 loopback 端口）里；正式 `~/.dsh`、正式 profile 与真实卡库都未被写入，模型请求全部落在本机桩端点（未调用任何真实模型，费用为 0）。

- **旧基线** `3256299`（票 11 分支 `ticket/11`）：235 条断言 / 27 个测试文件，隔离矩阵见「旧基线隔离验收矩阵」。
- **最终 HEAD** `66708af`（`integration/tavern-card-diff`，含评审修复 `a633b8b` 与缺口单源 `5334ae8`）：244 条断言 / 28 个测试文件；整组恢复标签、首次基线文案、重启缺口一致等项在真实浏览器里逐条复核定稿，见「最终真实浏览器定点复核（7 项）」。

## 交付物

| 项 | 值 |
| --- | --- |
| 可上传 ZIP | `dsh-tavern-card-diff.zip`（`node scripts/pack.mjs`） |
| ZIP SHA-256 | `692c02fd3ab9d8d55b40b4bba3cc4f467d75e514d22cb52b35880914fcc985ed`（361,838 字节；按最终 HEAD 重打包，README 已补验收索引） |
| 条目 | 12（`package.json`、`cordis.patch.yml`、`README.md`、`lib/` 9 个运行文件） |
| 宿主入口 / 浏览器入口 | `./lib/index.mjs` / `./lib/client.js` |
| 运行时依赖 | 无（`dependencies` 为空，ZIP 不带 `node_modules`） |
| 校验 | `node scripts/verify-zip.mjs` exit 0（宿主真实 `readZipEntries`/`readPluginFiles`/`scanUserPlugins`） |
| 所装文件与源码一致 | 安装目录 `lib/*` 9 个文件与 `package.json` 的 SHA-256 与 HEAD `66708af` 逐个相同（`ticket11-final-evidence/phase-h-reinstall.json`） |

## 清单校验（排除项）

ZIP 内不含测试、脚本、缓存、状态文件与用户历史：`test/`、`scripts/`、`.tavern-*`、`history/`、`node_modules/` 的匹配结果为 0。

## 旧基线隔离验收矩阵（3256299）

| 检查 | 结果 |
| --- | --- |
| 真实上传 ZIP（`card-upload` + `installUserPluginUpload`） | `ok:true`，生成 `.tavern-entry.mjs` 与 patch insert，`state: loaded` |
| 合成 JSON 卡导入 + card 模式会话（`startChat mode:card`） | ok，返回含 `cardSave` 的首帧 |
| 首次采集基线 | `origin: first-capture`，`seq 0` |
| 单字段/结构字段改动 | 一条 `origin: observe`；数组改动带语义条目 `items` |
| 1.5 秒窗口内两次保存 | 合并成 1 条，`notifications: 2` |
| 关闭记录期间改卡 → 重开 | 关闭期零记录；重开只补一条 `origin: resume`（`unstable`） |
| 窄栏 460px 面板 | 版本时间线、采集间隔警示、放大查看均可用 |
| 全屏并排同一张卡两版 | 打开成功，标注「大改 69%」与分组折叠 |
| 15,689 字长字段 | 面板只给窗口行；`expand` 返回全文 |
| 内置世界书条目 | 预览回 `unsupported`，零写 |
| 单条恢复 | `preview` → `restore`（带 `expectedRevision` + `expect`）成功并追加 `origin: restore` |
| 整组恢复（2 条） | 一次提交 `count: 2 / ops: 2`，记录 `restore.action: 'group'` |
| 同条目并发改动 | 回 `same-entry` + 新预览，卡上零写 |
| 删除卡（当时版本） | 标孤立、30 天倒计时、`lifecycle.kept` 列出；现版已取消自动清理，改为逐条手动处理 |
| 重新导入同路径 | 撤销孤立，历史原样 |
| 另存副本 | 弱匹配候选（`auto:false`）→ 用户确认后继承；副本链独立 |
| 更新重装 | `replaced:true` + `.tavern-restart.json`；重启后历史仍在 |
| 停用 | `.tavern-disabled` + insert 摘除；重启后 handler 回 `TAVERN_PLUGIN_NOT_FOUND` |
| 面板轮询 | 可见时约 2 秒一次；隐藏后 6.5 秒窗口内 0 次 |
| 零上下文注入 | 启用/停用两次等价请求：tools 30 对 30、名称集合无差异、system 归一化后相同、messages 0 差异 |

旧基线证据：`.tmp/tavern-card-diff/ticket11-evidence/`（`acceptance-11.md`、20 张真实绘制截图、`test-11.log`、`stub-requests.jsonl`、`isolated-cordis.patch.yml`、harness 20 个脚本）。本轮未重跑 200 MB 预算对照与全量等价请求对照（旧基线无相关变更，直接复用该证据）。

## 最终真实浏览器定点复核（7 项，HEAD 66708af）

隔离环境：`DSH_HOME=.tmp/tavern-card-diff/iso-11f/dsh-home`，profile `tavern`（复制真实 profile 后摘除真实用户插件绝对 insert、路径改写、模型端点改指本机桩 `127.0.0.1:36922`），web 端口 `36912`，Edge headless CDP `9334`（独立 `--user-data-dir`）。被测 ZIP 经 Tavern 真实上传通道安装，所装 `lib/*` 与 HEAD 逐文件 hash 相同。宿主入口 log 无 failed plugin（`dsh-tavern-stage` 仍报复制布局下的「舞台不可用」，属隔离布局问题，不在被测插件路径上）。

| # | 检查 | 真实结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 整组恢复标签不再出现 `#undefined` | 侧栏条目文本为 `2 项 · 整组恢复 2 条`；面板全文 `undefinedLines: []`（520px 与 460px 两次采样）。服务端记录仍只有 `items[]`、无顶层 `seq`/`path`（`hasSeq:false, hasPath:false`），标签走 `action === 'group'` 分支 | `ui-final-checks.json`、`ui-wide-narrow.json`、`shot-final-07-panel-520.png`、`shot-final-09-narrow-460.png`、`phase-f-group-verify.json` |
| 2 | 首次基线提示出现，manual 不冒充 | `first-capture` 时 `[data-baseline-note=first-capture]` = 「历史从首次成功采集基线时开始：比 #0 更早的改动没有被记录。」；执行 `card-diff:baseline` 后该节点为空数组，版本行显示「手动基线 · 基线 · #3」，旧历史一条未删 | `ui-03.mjs` / `ui-04.mjs` 输出、`shot-final-03-timeline.png`、`shot-final-04-manual-baseline.png`、`phase-b` |
| 3 | 460px 窄栏 + 并排全屏 | 460×900：`scrollWidth = 460`（无横向溢出），版本时间线、`1 处采集间隔`、放大查看均在位。1400×950 全屏层真实绘制：「同卡两版并排对比 `#183 → #1`」「11 处改动 · 大改 73%」；分组折叠按钮 `aria-expanded` 由 `true` 切到 `false` 生效 | `ui-wide-narrow.json`、`shot-final-08-overlay-dagai.png`、`shot-final-09-narrow-460.png` |
| 4 | 同 seq 采集间隔只记 1 条 | 真实申请下同一 seq 的缺口为 1 条：真实 `apply` 接缝复跑（fake ctx、受控 revision 抖动）live `gaps=[{seq:1,reason:'unstable'}]`，重启后 `[unstable@1, resume@2]` 各一条；活进程真实 UI 显示「1 处采集间隔」，重启后再启不增加 | `gap-single-source.log`、`phase-e-afterRestart1.json`/`afterRestart2.json`、`ui-final-checks.json` |
| 5 | 停用期外部写盘 → 重启 `resume`，再重启不重复 | 直接改 `profile-data/tavern/data/resources/cards/synthetic-11f.json`（不经 RPC，revision 不变），重启后新增 `#182 origin: resume, unstable: true, paths:['/scenario']`，gaps 恰 1 条 `{seq:182, reason:'resume'}`；再次重启 `total` 与 `gaps` 一字不变 | `phase-e-item5.mjs`、`phase-e-afterRestart1.json`、`phase-e-afterRestart2.json` |
| 6 | 整组恢复后 checkpoint/`bodyAt` 与真卡一致；重启改别字段无幻影 | 组记录 `items` 两条（`/description`、`/creator_notes`），`to` 侧值 = 恢复当时卡面（`Agent 改后的说明字段 v2` / 空文本），`card-diff:value` 读回一致；重启后只改 `/scenario`，新记录 `changes` 只有 `/scenario` 一条，对比 `#180 → #181` 亦只 1 处 | `phase-f-group-verify.json`、`phase-d-item6.json` |
| 7 | 更新重装 / 停用 / 回滚后历史仍在 | 重装：`replaced:true` → `state: restart` → 重启后 `state: loaded`，历史条数与最后序号与重装前逐项相同（183 条 / lastSeq 184）；停用：重启后 `card-diff:timeline` 回 `TAVERN_PLUGIN_NOT_FOUND`（真未加载）；重新启用：重启 `loaded`，历史仍 183 条 / lastSeq 184 | `phase-h-reinstall.json`、`phase-h-disable.json`、`phase-h-afterRestartDisabled.json`、`phase-h-enable.json`、`phase-h-inspect.json` |

### 项 4 的边界（如实说明）

活进程自然触发 `unstable` 在本轮没有成功：两进程并发写（185 次真实 `updateCard`）、1.49 MB 大卡、40 轮读前冲刷都没撞出「读前 revision 与读后 revision 不一致」。原因是真实宿主的 `updateCardRaw` 走 `cardStorage.withCardLock` 串行写入，单次 `readCardRaw` 约 15 ms，采集窗口很难落在两次写之间。因此「同一 seq 只记 1 条缺口」这一条的判定证据是真实 `apply` 接缝（`lib/collect.mjs` 的 `flush` 与 `lib/store.mjs` 的 `append` 唯一缺口登记点）+ 真实宿主里唯一自然产生的那条 `resume` 间隔，而不是活进程 UI 里的 unstable 计数。旧报告预测的「活进程显示 2 处」在 `66708af` 已随缺口单源修复消失（`merge-report-review.md` 的预测得到确认）。

## 复跑

```
node test/ticket-01.test.mjs   # 以及 package.json 中全部 28 个测试文件（npm test）
node scripts/pack.mjs
node scripts/verify-zip.mjs
```

最终 HEAD `66708af`：`npm test` 全量 **244 条断言 / 28 个测试文件** 通过、exit 0（`.tmp/tavern-card-diff/ticket11-final-evidence/npm-test-final.log`）；`pack` 与 `verify-zip` 均 exit 0。旧基线 `3256299` 为 235 条 / 27 个文件。

浏览器定点复核脚本保留在 `.tmp/tavern-card-diff/ticket11-final-evidence/harness/`（`env-*.mjs` 环境构建、`client.mjs`/`cdp.mjs` 客户端、`phase-*.mjs` 各核对阶段、`ui-*.mjs` 真实绘制截图、`stop.mjs`/`browser-stop.mjs` 收尾）。所有动作只指向隔离 home 与 loopback 端口，正式 `36804` 与正式 profile 未被触碰。

## 未覆盖

- 真实桌面 Electron 宿主下的同套流程（本轮与旧基线都是独立 web profile + headless Edge）。
- 多实例并发写同一分片、以及 `story`/`script` 模式的等价请求对照（旧基线只对照了 card 模式）。
- 活进程自然 `unstable` 的 UI 计数（见「项 4 的边界」）。

## 整组恢复标签显示缺陷（已复核通过）

旧记录里「整组恢复记录在时间线与全屏列表显示『恢复自 #undefined undefined』」这一条在最终 HEAD 已修复并复核通过，不再是待修项：

- 修法：`lib/client.js` 条目标签按 `entry.restore.action === 'group'` 分支，显示「整组恢复 N 条」；单条恢复仍显示「恢复自 #seq /path」。
- 服务端事实未变：组记录只有 `items[]`，没有顶层 `seq`/`path`（这是正确形状，恢复的是多条）。
- 真实浏览器复核：520px 与 460px 两次采样，条目文本为 `2 项 · 整组恢复 2 条`，全文无 `undefined` 行；`AX` 树命中「整组恢复」按钮。
- 影响面收窄为纯展示修复：恢复写入、历史与 `bodyAt` 一致性未受影响（项 6 已独立复核）。
