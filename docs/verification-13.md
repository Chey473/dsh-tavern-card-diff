# 票 13 长身份标签显示与恢复定位证据

本文件记录票 13（限制长身份标签显示并保留完整恢复定位）的改动、红绿过程与**未验边界**。用户已确认的最小方案：**只截短界面显示，完整 `identity.value` 仍是匹配与恢复定位的唯一依据**；不改存储格式、不改 RPC 契约、不改 diff/align 计算。

## 缺口来源

票 12 末尾登记在 [`docs/verification-12.md`](verification-12.md)「新发现缺口」：纯字符串数组的语义身份就是内容本身（`identity:{kind:'value', value:<整段内容>}`），`lib/client.js` 的条目行只对 `preview` 做 `clip`，`identityText()` 原样输出身份值。实测单条 96,005 字符身份 → 面板一条 47,577 px 高的行。

票 12 当时写的修复方向是「把 identity.value 也折叠，恢复所需全文改由 items/value 按需取」。本轮用户选的方向更小：**界面文字截短**，恢复路径不动——因为宿主侧 `structuralPlan` 本来就优先用记录自己的数组按下标取回身份（`item.identity` 只在缺省时兜底），完整值从来没有离开过历史。

## 改动（只有界面显示，一处 helper + 两个调用点）

`lib/client.js`：

1. 新增 `identityLabel(value)`：与既有 `clip` 同一把尺子（`CLIP = 400`），超长时保留前缀 400 字 + 中文省略提示「（身份已截短，共 N 字）」，N 是原长。
2. `identityText(item)` 的 `String(item.identity.value)` 换成 `identityLabel(item.identity.value)`——侧栏条目行与全屏并排层共用这一个函数，两处一起收敛。
3. 单条恢复预览的「按身份重定位」一行（`via[].value`）同样换成 `identityLabel`：这里原本也会把整段长内容铺进侧栏。

**没有做的事**（有意，避免扩张）：

- 不在 `title` / `aria-label` 里再存一份全长：那只是把同一份内容换个属性撑界面，测试里专门断言了所有 props 序列化后 < 40 KB。
- 不改 `lib/diff.mjs` 的 `ALIGN_BUDGET` / `preview` 120 字策略，不改 `store.mjs` 的 `foldSide` / 分页，不改 `restore.mjs` 的定位与匹配。
- 不改 `lib/markdown.mjs` 的 `identityText`：复制出去的是给人读的 Markdown，值必须完整（既有规格要求），那里继续输出全长。

## 红 → 绿

新增 `test/ticket-13.test.mjs`，三项。**先跑红**：

```
node test/ticket-13.test.mjs
  FAIL 真 handle + 真 client：96 000 字的身份标签显示有界… 96127 字
  ok   单条恢复
  ok   整组恢复
失败 1 项 / EXIT:1
```

失败值 96,127 = 400 字前缀之外还完整塞进了两条 96,000 字身份（其中一条在渲染里被计为 96,127）。**恢复两项在红阶段就通过**——这本身就是结论：既有恢复路径本来就是按完整内容匹配的，票 12 登记的缺口只存在于显示层，不是定位层。

改完 `lib/client.js` 后同一文件转绿（3 项 ok，exit 0）。

## 新增自动化断言要点

| # | 用例 | 接缝 | 断言要点 |
| --- | --- | --- | --- |
| 1 | 96,000 字身份标签显示有界、有中文省略提示，返回值 identity 完整 | 真 `apply` + 假 `ctx.tavern` 的 handle + 真 `lib/client.js` + fakeReact | `timeline` 里两条 `items[].identity.value` 逐字等于卡上原值且 length 全是 96,000（**RPC 层不截断**）；面板两条身份标签各自 < 700 字、含「身份已截短，共 96000 字」、保留前缀；两条标签可见文字**完全相同**（同前缀边界成立）；全屏文本里不含任何一份全长内容；所有元素 props 序列化 < 40 KB（暗藏在属性里同样算失败）；整屏文本 < 5,000 字 |
| 2 | 同前缀长身份的单条恢复按完整内容匹配 | 同上 | 两条共享前 400 字的 96,000 字长值都进数组后，点第一条的「恢复这条旧值」→ 预览「覆盖范围 1 处」→ 确认：数组变成 `['旧A','旧B',longB]`，删掉的是被选中的 `longA`，`longB` 逐字完整留下 |
| 3 | 同前缀长身份的整组恢复一次提交两条 | 同上 | 两条都加入整组 → 预览「实际写 2 条 / 2 个指针」→ 确认后数组回到 `['旧A','旧B']`，且 `updateCardRaw` 只被调用 1 次（不拆多批） |

旧断言一条未放宽：`ticket-02-repair` 里「内容 x / 不得是 name <下标>」那条原样通过（短身份不触发截短，输出与之前逐字相同）。

## 实跑（分支提交前快照，基线 2c9fc08）

```
npm test                      # 30 个测试文件，251 项 ok，0 项 FAIL，exit 0
node scripts/pack.mjs         # exit 0
node scripts/verify-zip.mjs   # exit 0，12 条目，宿认识别 dsh-tavern-card-diff@0.1.0
git diff --check              # exit 0
```

- 检查项：**251 项 / 30 个测试文件**（票 12 基线 248 / 29，本轮 +3 项、+1 文件；旧检查项一条没删也没放宽）。计数口径沿用旧文档：`npm test` 日志里的 `ok` 行数。
- 分支期 ZIP：`dsh-tavern-card-diff.zip`，365,593 字节，SHA-256 `85e03e07…`（`docs/` 不进 ZIP）。

## 最终 HEAD 复跑（文档提交后）

本文件是仓内最后一次改动，所以「文档提交后的 HEAD」就是本文件所在提交。在该 HEAD 上重跑全套，不复用任何前序 SHA 的结论：

```
npm test                      # 251 项 ok / 0 FAIL / 30 个测试文件，exit 0
node scripts/pack.mjs         # exit 0
node scripts/verify-zip.mjs   # exit 0（12 条目，宿认识别 dsh-tavern-card-diff@0.1.0）
git diff --check              # exit 0
sha256sum dsh-tavern-card-diff.zip
  # f1732afa711abc7e282655041142ba18d38ec15d5a7c656864a00927bc12798c  365,779 字节
```

最终 ZIP 与**已做真实界面验收的包**只差 README 一段文字（界面验收用的是 365,593 字节 `85e03e07…`）；`lib/*` 九个文件与 `package.json` 逐字相同，两个包都跑过 `INSTALL_MATCHES_HEAD`：安装后 `lib/*` 与仓库 HEAD 的 sha256 一致。`docs/` 不进 ZIP。

确切 HEAD 与每次检查的 exit 记在 `.tmp/tavern-card-diff/ticket13-evidence/head-sha.txt` 与 `final-exits.txt`（证据在仓外，避免「改文档就改 HEAD」的循环）。

## 合入

本分支 `repair/identity-label-bound`（代码+文档 `b3e7a2d`、记录补提交号 `a697aef`），基线 `2c9fc08`（= `integration/tavern-card-diff` 当时 HEAD；`git merge-base` 复核过，没有夹带别的提交）。已由协调方以 `--no-ff` 中文合入 `integration/tavern-card-diff`，合并提交 `c44f66e`，实现一行未改。父票 `issues/13-*.md`、父 `spec.md`、正式 profile 均未改动，也没有把任何验收改成「已通过」。

## 真实宿主定点复核（隔离 DSH home + 真实上传 + headless Edge）

合入后的独立复核，2026-11-17 10:16–10:52（Asia/Shanghai）。全部动作在隔离 DSH home `.tmp/tavern-card-diff/iso-12`（票 12 建的 1.4 G 副本，本轮复用）与 loopback 端口内完成；正式 GUI 127.0.0.1:63001 与 `~/.dsh` 正式 profile、真实卡库只作只读复制源，未写入，未执行 dump-config。模型请求全部落在本机桩端点，**未调用任何真实模型**，费用 0。

| 项 | 值 |
| --- | --- |
| DSH_HOME | `.tmp/tavern-card-diff/iso-12/dsh-home`（保留） |
| profile / web | `tavern` / `127.0.0.1:36932` |
| 桩模型端点 | `127.0.0.1:36942` |
| 浏览器 | Edge headless 150.0.4078.65，CDP `9344`，独立 `--user-data-dir` |
| 被测包（界面验收） | `dsh-tavern-card-diff.zip` 365,593 字节 `85e03e07…`，真实上传通道安装，`replaced:true` |
| 交付包（README 定稿后重打重传） | `dsh-tavern-card-diff.zip` 365,779 字节 `f1732afa711abc7e282655041142ba18d38ec15d5a7c656864a00927bc12798c`，`INSTALL_MATCHES_HEAD true`；两包差异仅在 README |
| 安装核对 | 9 个 `lib/*` 逐个 sha256 与仓库 HEAD 相同，`package.json` 相同（`INSTALL_MATCHES_HEAD true`） |
| 合成卡 | `cards/synthetic-13.json`，两条 96,000 字开场白共享前 400 字，仅尾字符 A/B 不同 |

### 结论（逐条对应票面验收）

| # | 断言 | 实测 | 证据 |
| --- | --- | --- | --- |
| 1 | 96k 长身份在**返回值**里仍完整（RPC 不截断） | `items[].identity.value` 两条各 96,000 字，逐字等于卡上原值 | `p13-setup.json` |
| 2 | 侧栏身份标签**有界**、有中文省略提示 | 每条标签 422 字符文本（400 字前缀 + 「…（身份已截短，共 96000 字）」），两条可见文字完全相同 | `ui13a-display.json`（`rows[].textLen` 546 是 `innerText` 含折行换行符；`textContent` 口径 422，见下方说明）、`shot-13-02b` |
| 3 | 单条目行**行高收敛** | 232 px（520 宽视口）；票 12 同一形态是 47,577 px | `ui13a-display.json`（`rows[].h`） |
| 4 | 460px 窄栏**无横向溢出** | `docScrollWidth 460 / bodyScrollWidth 460`、越界节点 0；身份行 267 px 高、424 宽 | `ui13a-display.json`（`m460`、`p460`）、`shot-13-03b` |
| 5 | 全屏层**不留**完整长身份 DOM | 1400 与 460 两种宽度下 `A×300 / B×300` 长跑均为 false，`clipNotes` 命中截短提示，越界节点 0 | `ui13b-overlay.json`、`ui13j-overlay-scoped.json` |
| 6 | 单条恢复预览**不留**完整长身份 DOM | 预览态 `longestText 3842`、无长跑、无溢出；目标值行只报「（96000 字符，点开读取）」 | `ui13d-preview.json`、`shot-13-06` |
| 7 | 同前缀不同尾值**单条恢复不误配** | 两条预览分别定位 `/alternate_greetings/2` 与 `/alternate_greetings/3`；恢复第一条后卡上数组变成 `['旧A','旧B', longB]`，`longB` 逐字 96,000 字保留 | `rpc13-locate.json`（`previewsDiffer true`） |
| 8 | 同前缀不同尾值**整组恢复不误配**、不拆批 | 整组预览 `count 2 / ops 2`，两条分别定位 `/2` 与 `/3`；一次提交 `count 2 / ops 2`，数组回到 `['旧A','旧B']` | `rpc13-group.json` |
| 9 | **计算成本未降低**（显示截短 ≠ 少算） | 首屏 `timeline` 返回体 193,473 字节，两条 96,000 字身份仍整段参与对齐与定位；`ALIGN_BUDGET`、`store` 分页、`restore` 匹配一行未改 | `p13-setup.json`（`timelineBytes`）、`git diff` |

**完整身份 RPC 仍在不是漏洞。** `card-diff:timeline` / `items` 继续返回完整 `identity.value`，这是恢复定位的唯一依据；本票只改界面显示，边界仍由既有 `ALIGN_BUDGET = 256 KB` 与 4 MB 返回限额约束（票 12 `p7-identity-scale.json` 已量化：单侧超预算就退化成逐位置改动）。

> 长度口径：判定用的是**渲染出来的可见文字**（`innerText` 的 546 含每行折行插入的换行符）；去掉换行符的真实文本长度是 422 字符 = `内容 ` + 400 字前缀 + ` …（身份已截短，共 96000 字）`（仓内按同一套 `clip`/`identityLabel` 复算确认）。两种口径都远小于 96,000，且都含中文省略提示，结论不受口径影响。

### 截图

`.tmp/tavern-card-diff/ticket13-evidence/`：

| 文件 | 内容 |
| --- | --- |
| `shot-13-01-panel-first.png` | 打开卡后的首屏（未展开条目） |
| `shot-13-02b-identity-clip-520.png` | 侧栏 520：两条同前缀身份都截到 546 字并报原长，行高 232 px |
| `shot-13-03b-identity-clip-460.png` | 侧栏 460：同一行折行后 267 px，页面 `scrollWidth` 仍是 460 |
| `shot-13-06-single-preview.png`、`shot-13-06b-preview-visible-520.png` | 单条恢复预览：目标值只报长度、点开读取 |
| `shot-13-08-overlay-real-pair-1400.png` | 全屏层 `#1 → #5` 真实两版并排 |
| `shot-13-08b-overlay-items-open-1400.png`、`shot-13-09b-overlay-items-open-460.png` | 全屏层条目清单展开后的身份标签（1400 / 460） |

（`shot-13-02`/`shot-13-03`/`shot-13-04`/`shot-13-05`/`shot-13-07`/`shot-13-08c`/`shot-13-09`/`shot-13-09c` 是同点位的前后尝试与整视口版本，判定一律以上表列出的为准。）

### 复跑

```
cd .tmp/tavern-card-diff/ticket13-evidence/harness
node env-links.mjs && node stub-llm.mjs &
node launch.mjs && node wait-ready.mjs
node install.mjs <repo>/dsh-tavern-card-diff.zip && node restart.mjs
node browser-launch.mjs
node p13-setup.mjs
node ui-13a-display.mjs && node ui-13j-overlay-scoped.mjs && node ui-13d-preview.mjs
node rpc-13-locate.mjs && node rpc-13-group.mjs
node browser-stop.mjs && node stop.mjs && pwsh -File cleanup-junctions-13.ps1
```

### 收尾状态

- 隔离宿主与 headless Edge 已停；`36932`/`36942`/`9344` 复查 0 个 LISTENING。
- 隔离 `node_modules` 的 12 个 junction 只删链接：`targetStillThere=True`、`afterReparseCount=0`、`appsStillIntact=True`；正式 profile 与正式 app 仍在。
- 证据目录 `ticket13-evidence` 保留；分支 / worktree / stash 一个未删。

## 未验 / 边界

- **仍未验证**：Electron 桌面宿主（与旧基线一致）。
- **仍未做**大卡性能基准：本票不承诺任何性能指标，也不改对齐/分页预算；96 KB 身份在**计算层**仍按原样参与对齐与 diff，**显示层截短不降低计算成本**（这是本票有意保留的行为，不是缺口）。
- 可访问性只做到「屏幕阅读器读到截短版 + 原长提示」；没有做「展开读全长身份」的入口，属于后续票。也没有在 `title` / `aria-label` 里藏全长（那是换个属性撑界面）。
- 截短阈值沿用 `CLIP = 400`，与 `preview` 同一把尺子；本轮只在 460 / 520 / 1400 三档宽度量过行高与溢出，没有做逐像素视觉比对。
- 真实宿主下的 96 KB 身份仍会让首屏 `timeline` 返回体到约 193 KB（两条）。这是 `ALIGN_BUDGET` 内的既有行为，本票未改；如需继续压缩返回体，属于后续票（票 12 的「折叠 identity」方向仍然可选，但会动恢复定位）。