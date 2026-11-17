# 票 12 收尾显示与回归证据

本文件记录票 12（补齐规格收尾显示与回归证据）的改动、验证与**未验边界**。旧证据基线与本轮新增项分开写：**旧结论一律沿用旧基线，不因本轮改动重述为"已复核"**。

## 旧证据基线（本轮未重跑，原样沿用）

| 项 | 值 |
| --- | --- |
| 旧基线 HEAD | `66708af`（`integration/tavern-card-diff`，其后仅合并票 11 文档定稿至 `a526505`） |
| 自动化 | `npm test` 244 条断言 / 28 个测试文件，exit 0 |
| 真实浏览器 | 隔离 home + headless Edge 的 7 项定点复核（见 [`docs/verification-11.md`](verification-11.md)「最终真实浏览器定点复核」） |
| ZIP | `692c02fd…`（361,838 字节，12 条目） |

旧基线里的界面措辞是「大改」「含 N 次写入」，结构条目行只有语义条目清单——这正是票 12 要补的三处缺口。旧证据仍然有效，但它描述的是**旧措辞**；本轮改了措辞与结构行显示，因此**不再拿旧截图当新界面的证据**。

## 本轮改动（只动显示与证据，不动采集/存储/恢复语义）

1. **结构改动行也显示路径与上下堆叠的旧值/新值**（规格故事 2 / 13）：`lib/client.js` 的 `Change` 里，`structural` 行不再跳过 `line('from')` / `line('to')`。路径本来就在标题行；旧值在上（红、删除线）、新值在下（绿），窄栏照样可读。语义条目清单、条目总数、单条恢复入口全部保留，仍然**不给整段覆盖入口**。
   - 大值不搬进 RPC：单侧超 64 KB 时宿主只回 `{present, omitted}`，界面显示「（N 字符，点开读取）」+「读取完整值（N 字符）」，点了才经 `card-diff:value` 按 64 KB 分块读回；首屏一个字节的正文都不预取。
   - 全屏并排层（`CompareRow`）复用同一套：结构行原先没有读取入口，现在也能按需读整段旧新值。
2. **大规模变更标签**（规格故事 19）：时间线版本行与全屏层标题都从「大改」改为「大规模变更」（全屏层带比例，如「大规模变更 64%」），并新增一条明说：按对齐后变化的叶值比例判定，**不据此标「从原版恢复」**，来源仍只有工作台轮次线索或「来源未知」。判定逻辑一行未改（仍是 60% 阈值、只影响检查点策略）。
3. **本条含 N 次写入**（规格故事 7）：记录头文案从「含 N 次写入」改为「本条含 N 次写入」；N=1 时仍不出现这句。数值本身来自宿主侧真实合并计数，界面不重算。

## 新增自动化（不放宽旧断言）

新增 `test/ticket-12.test.mjs`，4 项、两类接缝：

| # | 用例 | 接缝 | 断言要点 |
| --- | --- | --- | --- |
| 1 | 侧栏结构行旧新值上下堆叠、长值按需分块读 | 真 `lib/client.js` + fakeReact | 路径可见；两侧 `data-side` 依次为 `from`/`to`；折叠侧写「N 字符」；条目清单与单条恢复仍在；点读取后显示「已读取 N 字符」，且 `card-diff:value` 至少两页、参数落在同一 `(card, seq, path, side)` |
| 2 | 合并次数文案 | 真 client + fakeReact | 有 3 次写入时出现「本条含 3 次写入」；只有 1 次时不出现「本条含 1 次写入」 |
| 3 | 真 handle + 真 client：结构大值分块读、真实合并计数 | 真实 `apply` + 假 `ctx.tavern` + 注册的 `handle` | 两次写入落在同一窗口 → 界面「本条含 2 次写入」；开场白组折叠需先点开；结构行两条边都在、旧侧「（空数组）」如实说；长数组经 `card-diff:value` 分多页读回；`host.maxResult` ≤ 4 MB（替身按真实限额抛错） |
| 4 | 真 handle + 真 client：大规模变更标签 | 同上 | 时间线出现「大规模变更」且**不再出现「· 大改」**；全屏层「大规模变更 N%」+「不据此标『从原版恢复』」 |

旧断言一条未放宽，且顺带**加强**了两处：

- `ticket-01` 仍直接断言 `entry.notifications === 4 / 3 / 1`（服务端计数），一条没动；本轮只是另加界面措辞断言。
- `ticket-03` 原来那条 `/1 处改动|大改/` 是**二选一**的宽断言（措辞一改就自动通过，等于没测）。本轮把它拆成必须同时成立的四条：总处数、`大规模变更 100%`、**不许出现**「· 大改」、必须出现「不据此标『从原版恢复』」。旧的那条语义被覆盖得更严，不是删掉。

## 合入

- 干净祖先核对：`git merge-base integration/tavern-card-diff repair/spec-close-gaps` = `a526505`，即**修复分支就长在合入目标上**，没有夹带别的提交。
- 合入方式：`git merge --no-ff repair/spec-close-gaps -m "合并: 票 12 结构行旧新值与大规模变更标签（bd8e503）"`，产生合并提交 **`1ca5b09`**（父：`a526505` + `bd8e503`）。

## 本轮实跑（合入 HEAD `1ca5b09`）

```
npm test                          # 29 个测试文件，248 项 ok，0 项 FAIL，exit 0
node scripts/pack.mjs             # exit 0，生成 dsh-tavern-card-diff.zip
node scripts/verify-zip.mjs       # exit 0，12 条目，宿认识别为 dsh-tavern-card-diff@0.1.0
git diff --check                  # exit 0（无空白字符错误）
```

- 检查项：**248 项 / 29 个测试文件**（旧基线 244 / 28，本轮 +4 项、+1 文件，旧检查项一条没删也没放宽）。计数口径与旧文档一致：`npm test` 日志里的 `ok` 行数。
- 本轮 ZIP（两次打包，逐文件一致）：

| 阶段 | 字节 | SHA-256 | 用途 |
| --- | --- | --- | --- |
| 合入 HEAD `1ca5b09` 首次打包 | 364,083 | `f70f9b48e739921bb10cf7d777fc25ea333ab63985b11585c1d17c0e7f042ac0` | 真实上传安装 + 全部浏览器定点复核都用这一个 |
| 验收记录写入后再打包 | 364,371 | `5eab0a4ae8a644d72b5b943955094b76384bdd1971d64ead3a99029a063c3b6e` | 交付哈希 |

两次的差异只能来自 `README.md`（写入了「已复核 / 仍未验证」两段）。`docs/` 不进 ZIP（`unzip -l` 里 `docs/` 条目数 0，本文件不参与打包）；12 个条目逐个与 `git show HEAD:<path>` 比对 SHA-256 全部 `same`（`same=12 diff=0`）。最终交付包已按第二次哈希**重新真实上传**并复核安装结果：`install-final.log` 记录上传 `sha256 5eab0a4a…`、`bytes 364371`、`install ok:true replaced:true`，安装目录 9 个 `lib/*` 与 `package.json` 仍与 HEAD 逐文件相同（`INSTALL_MATCHES_HEAD true`）。因此**交付哈希 = 真上传验收所用的包哈希**，界面上验过的代码与交付包是同一份 `lib/*`。
- 证据目录：`.tmp/tavern-card-diff/ticket12-evidence/`（`head-sha.txt`、`npm-test.log`、`pack.log`、`verify-zip.log`、`install.log`、`ui12*.json`、`shot-12-*.png`、`harness/`）。

## 真实宿主复核（隔离 DSH_HOME + 真实上传 + headless Edge）

环境：`DSH_HOME=.tmp/tavern-card-diff/iso-12/dsh-home`，profile `tavern`（从真实 profile 复制 `node_modules` 与 `~/.dsh/apps/dsh-tavern`，摘掉真实用户插件的绝对 insert、路径改写到隔离 home），web `127.0.0.1:36932`，桩模型端点 `36942`（零费用，未调用任何真实模型），Edge headless CDP `9344` + 独立 `--user-data-dir`。正式 `127.0.0.1:36804`、正式 profile 与真实卡库全程只读，未执行任何写命令（未 dump-config）。

被测包：`dsh-tavern-card-diff.zip`，上传 sha256 `f70f9b48…`（364,083 字节，第一次打包）；全部界面检查用这一个跑完后，仅改 README 再打包得 `5eab0a4a…`，已重传并核对 `replaced:true` + `lib/*` 逐文件一致（见 `install-final.log`）。

| # | 检查 | 结果 | 证据 |
| --- | --- | --- | --- |
| 0 | 安装与 HEAD 逐文件一致 | 上传 → `installUserPluginUpload` `{ok:true, replaced:false}`；9 个 `lib/*` 与 `package.json` 逐文件 SHA-256 与 HEAD 全部相同（`INSTALL_MATCHES_HEAD true`） | `install.log`，`iso-snapshot/installed-plugin/lib` |
| 1 | 结构行显示字段路径 | `/alternate_greetings` 出现在结构行标题，条目总数「条目结构 · 22 处」照旧 | `ui12q-clean.json`、`shot-12-24-structural-sides-crop.png` |
| 2 | 上下堆叠：旧在上、新在下 | 两个 `[data-side]` 依次 `from`→`to`，`top` 42961 < 42980（旧在上）；配色旧侧 `color(srgb 0.849 0.417 0.315)` + `line-through` + `opacity .72`，新侧 `0.280 0.611 0.429` + 无删除线 | 同上，`colors` 字段 |
| 3 | >64 KB 长结构值：首屏只报长度、不预取 | 折叠态新侧文案「（96237 字符，点开读取）」+ 按钮「读取完整值（96237 字符）」；整轮首屏 26 次 RPC 只含 `overview`/`timeline`，`card-diff:value` = **0** | `ui12v-clean.json`（`firstPaint`、`folded`） |
| 4 | 点开读取：按 64 KB 分块 | 点击后恰好 2 次 `card-diff:value`：`offset 0` 与 `offset 65536`，参数同落在 `{card, seq:1, path:'/alternate_greetings', side:'to'}`；界面转「已读取 96237 字符」 | `ui12v-clean.json`（`valueRpcs`） |
| 5 | 条目清单与单条恢复仍在 | 结构行内仍是语义条目清单（`+ 内容 …`/`− 内容 …`），「恢复这条旧值」「加入整组恢复」照旧 | `shot-12-19/24` |
| 6 | 本条含 2 次写入（真实合并计数） | 同一 1.5 s 窗口内两次真实 `updateCard`（整段数组 + 单字段）→ `timeline` 的 `notifications:2`，界面写「2 项 · 本条含 2 次写入」；只有 1 次写入的 #2 记录不出现该句 | `p1-setup.json`、`shot-12-22` 区域、`ui12r-final.json` |
| 7 | 时间线标「大规模变更」，不再用「大改」 | 版本行 `#1 观察采集 · 2 项 · 大规模变更 · 2026-11-16 14:34:34`；全文无「· 大改」 | `ui12r-final.json`、`shot-12-21-timeline-large-label.png` |
| 8 | 全屏层标比例且不冒充原版恢复 | 标题行 `#0 → #1`、`2 处改动 · 大规模变更 64%`；明说「大规模变更：按对齐后变化的叶值比例判定，不据此标「从原版恢复」——来源仍只有上面那条线索」；来源仍是「来源未知」/「来源为观察推断，未经验证」 | `ui12j-entry.json`、`ui12m-overlay.json` |
| 9 | 全屏层结构行也给两侧值 | 全屏层结构行同样给出 `旧值 ["开场白一","开场白二"]` / `新值 …（省略 95832 字，完整值请在下方读取）…`，并保留「并排读取差异」 | `ui12p-close.json`、`shot-12-12` |
| 10 | 全屏层结构行读取入口可用 | 点「并排读取差异」→ 1 次 `card-diff:compare-text`（`path:'/alternate_greetings'`），行内随即出现「展开全文」 | `ui12n-struct-overlay.json` |
| 11 | 460px 无横向溢出 | `innerWidth 460`，`documentElement.scrollWidth 460`、`body.scrollWidth 460`，扫描全页无 `right > innerWidth+1` 的元素；两侧值宽 424、右边界 445 | `ui12t-460b.json`、`shot-12-17` |
| 12 | 460px 全屏层也不溢出 | 全屏层打开时 `docScrollWidth 460`、溢出节点 0；「大规模变更 N%」与那句不冒充原版恢复仍在 DOM | `ui12t-460b.json`（`overlay460`）、`shot-12-18` |

截图（`.tmp/tavern-card-diff/ticket12-evidence/`）：`shot-12-19-structural-folded-520.png`（结构行折叠态）、`shot-12-24-structural-sides-crop.png`（两侧值裁剪）、`shot-12-21-timeline-large-label.png`（时间线标签）、`shot-12-20-structural-read-520.png`（读取后）、`shot-12-17-narrow-460-panel.png`、`shot-12-18-overlay-460.png`。

## 新发现缺口（如实登记，本轮未修、未放宽）

**纯字符串数组的「身份」就是内容本身，身份值没有截断。** `lib/diff.mjs` 给纯字符串数组产出 `identity:{kind:'value', value:<整段内容>}`；`lib/client.js` 的条目行只对 `preview` 做 `clip`，`identityText(item)` 原样输出身份值。于是当某条开场白很长时：

| 观测 | 值 |
| --- | --- |
| 单条 `items[].identity.value` 长度 | 96,005 字符 |
| 首屏 `card-diff:timeline` 返回体 | 100,409 字节 |
| 面板里单条条目行渲染出的 DOM 文本 | 96,132 字符，高度 47,577 px |

这**不属于票 12 引入**（`git show a526505:lib/client.js` 同一处即如此），但与本票「大值不搬进 RPC / 首屏不预取」的意图相冲突：结构行两侧的 96 KB 已经折叠成「点开读取」，条目清单里的同一段内容又整段进了返回体与 DOM。

上界由现有预算约束：`ALIGN_BUDGET = 256 KB`，单侧超预算就不再走结构对齐、退化成逐位置改动（见 `p7-identity-scale.json`：20 条 × 150 KB 的数组 `changesTotal 60`、`structural:null`、返回体仅 23,336 字节）。因此该缺口最多带来**每侧 ≤256 KB** 的额外返回与 DOM，不会顶穿 4 MB 返回限额；但 96 KB 单条仍会让面板出现一条 4.7 万像素高的行。

修复方向（未做）：把 `identity.value` 也按同一把尺子折叠（超阈值只留长度 + 前缀），恢复定位所需的完整内容改由 `card-diff:items`/`card-diff:value` 按需取。需同时改接缝断言与恢复定位路径，不能在显示层单独截断。

> **后续（票 13）**：用户选定的是更小的那条路——只截短**界面**文字，完整 `identity.value` 仍留在返回值与历史里。实测既有恢复路径本来就按完整内容匹配（票 13 的红阶段里两项恢复断言直接通过），因此不需要动 `card-diff:items` / 定位算法。改动与证据见 [`docs/verification-13.md`](verification-13.md)；上面这张观测表描述的是**票 12 当时的旧界面**，不是现状。

## 未验 / 边界

- Electron 桌面宿主未验（与旧基线一致）。
- 大规模变更的 60% 阈值只有比例计算与标签表现被复核，**没有做大卡性能基准**（与旧基线一致，规格也未承诺）。
- 未验证真实并发读者下的 1.5 s 合并窗口抖动（票 11 已记录活进程自然 `unstable` 难复现）。
- `460px` 量的是 `scrollWidth` 与元素右边界，未做逐像素视觉比对。

## 清理

- 隔离宿主进程、headless Edge、桩模型端点全部停止：`36932`/`36942`/`9344` 复查 0 个 LISTENING。
- 隔离 `node_modules` 的 12 个 junction 用 `rd` **只删链接本身**（`cleanup-junctions.ps1` 先核目标仍存在再删，`afterReparseCount=0`），`apps/dsh-tavern` 副本仍在。
- 未删分支、worktree、stash 或已有证据；未动正式 profile 与 36804。

## 回滚

只改了 `lib/client.js` 的显示、`README.md`、`package.json`（测试清单）与新增 `test/ticket-12.test.mjs` + 本文件。回滚即 `git revert` 本票提交（合并提交用 `-m 1`）：宿主采集、存储、恢复、格式闸门与 RPC 契约都没有变化，不需要数据迁移。
