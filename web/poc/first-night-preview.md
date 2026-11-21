# t5 ·「和 AI 队友一起过第一夜」首页一键玩法 —— 怎么复现（含截图）

> 这一条**只动 `web/` 源码**，没有改后端契约：一键开局发的是**已经存在**的
> `!do("first_night", "")`（`strat_first_night` 会自己拆成 木头→工作台→木镐→石镐→
> 庇护所/睡觉→吃饱 的子单，已满足的自动跳过）；状态读的是 t4 已有的
> `job:list` / `job:changed` / `job:stop` / `job:retry` 与 `board:list`。

## 1. 改动文件

| 文件 | 作用 |
| --- | --- |
| `web/src/api/first-night-core.ts` | **新增**。判据叶子（零依赖）：五态→中文/色调、父单/子单识别、进度只数 done、失败码→三类"请求协助"、合成视图 `summarizeNight()`。 |
| `web/src/components/FirstNightCard.vue` | **新增**。卡片本体：一键按钮 + 作业状态（已接单/执行中/结果）+ 步骤进度 + 停止/重试 + 请求协助。 |
| `web/src/stores/board.ts` | **追加一段**（t5）：`night` 状态、`refreshNight()`（`job:list` + `board:list` 双 list + 竞态守卫/防抖）、`startFirstNight()`、`stopNightJob()`、`retryNightJob()`、`retryNightStep()`、`initNight()`（`job:changed`）。 |
| `web/src/views/ConsoleView.vue` | 首页挂载 `FirstNightCard`（对话区与快捷指令之间）。 |
| `web/src/views/BoardView.vue` | 任务板页顶部挂载同一张卡（一眼看到"作业状态"与"板上子单"）。 |
| `web/scripts/first-night-core-unit.mjs` | **新增**离线单测（228 断言，含 2 个变异体）。 |
| `web/poc/first-night-card-preview.{html,ts}` | **新增**离线夹具：挂**真实组件** + t4/t5 形状的假数据。 |
| `web/poc/first-night-shot.py` | **新增**截图脚本（playwright/Chromium）。 |

## 2. 离线单测（不需要服务器）

```bash
node web/scripts/first-night-core-unit.mjs      # t5 first-night-core: 228 passed, 0 failed
```

覆盖：五态中文/色调、父单 ≠ 子单 ≠ 孙子单、进度只数 `done`（卡住的不进分子）、
`NO_TOOL/NO_ITEM → 缺工具`、`NO_PATH/STUCK/TIMEOUT → 路走不通`、
`NO_TARGET+找不到玩家 → 玩家不在身边`、`INTERRUPTED → 被打断（**不是**求助）`、
未知码不静默（原样显示 code/message）。

两个变异体（证明断言抓得住回退）：

* `mutant-noassist`：把 `ASSIST_KINDS` 清空 ⇒ "缺工具/寻路/玩家不在要算请求协助"三条**变红**，
  而"被打断不算协助"仍绿；
* `mutant-noskill`：父单识别不看 `skill === 'first_night'` ⇒ "父单是最新那张 first_night"**变红**。

## 3. 类型检查与构建

```bash
cd web && npm run typecheck && npm run build     # 都干净
```

## 4. 界面三种状态（截图 + 复现步骤）

```bash
cd web && npm run dev                            # 5173
python web/poc/first-night-shot.py               # 需要 playwright + chromium
```

产物（本目录）：

| 截图 | 状态 | 说明 |
| --- | --- | --- |
| `first-night-accepted.png` | **已接单** | `已接单` + `进度 0/6`；父单刚建、六步全在 `排队中`（ack 里的 `jobId` 直接作为第一帧显示，不等轮询）。 |
| `first-night-running.png` | **执行中** | `执行中` + `进度 2/6`；步骤逐条显示 完成/在做/排队中，`做木镐 已采集 1/3`；`停止`可点、`重试`不可点。 |
| `first-night-failed.png` | **失败** | `失败` + 红色原因行 `NO_PATH: 到不了那棵树…`；每步保留原始码；下方「队友在请求协助」列出三条（路走不通/缺工具×2）；`重试`可点、`停止`不可点。 |
| `first-night-stopped.png` | **已停止** | `已停止` + `第 2 次` + 「上次为什么没成：NO_TOOL…」；`重试`可点。 |
| `first-night-done.png` | **成功** | `成功` + `进度 6/6`，六步全绿；并明确"她真的执行了这个动作"（t9 之后 succeeded 只表示真执行过，旧的"只回了一句话"降级文案已删除）。 |
| `first-night-unexecuted.png` | **未执行** | `failed + settledBy='unexecuted'`：说清"这次没有真做"，并原样透出服务端 reason；进度仍是 `0/6`（她确实一步没做）。 |
| `first-night-action-missing.png` | **动作不在了** | `failed + settledBy='action-missing'`：说清"动作执行过但没有回报结果 → 这次的结果不可信"，并带出 `executedLabel`。 |
| `first-night-stopping.png` | **停止中（还在收尾）** | `job:stop` 回执 `stillExecuting=true`：徽章是「停止中（还在收尾）」+ 明说"界面先不显示已停止"，并多一个「再确认」按钮 —— **不**显示成已停止。 |
| `first-night-home-layout.png` | **首页布局** | 真 `ConsoleView`（喂假 store）+ 卡片：位置在「对话」与「快捷指令」之间，就是玩家点一键开局的地方。 |
| `first-night-app-board.png` | 真实外壳 | `/board` 页（真实应用、无 mindserver）：卡片真的挂上去了，空态是"还没开始"，按钮因离线而禁用。 |

夹具支持 `?state=accepted|running|failed|stopped|done|unexecuted|action-missing|stopping`（单卡）与 `?view=home`（真首页布局）。

> 截图里的**数据**是假数据（无 mindserver/无真 bot），但**组件、样式、判据全是真的**
> —— 夹具只把 `store` 与 `night` 的状态摆成后端会给出的形状（字段照抄
> `panel_job_server.js` 的 WIRE_FIELDS 与 `board:list` 的返回）。

## 5. 接真机怎么走（一步不差）

1. `启动面板.bat`（mindserver + 面板），进游戏、让 bot 进服；
2. 首页点 **「和 AI 队友一起过第一夜」** ⇒ 面板发 `!do("first_night", "")`；
   ack 里带回 `jobId`，卡片先显示 **已接单**，随后 `job:changed` 推成 **执行中**；
3. 任务板（`/board`）能同时看到父单 `第一夜生存` 与六步子单；卡片按子单算进度 `x/y`；
4. 缺工具/寻路卡住/玩家不在 ⇒ 卡片出「队友在请求协助」+ 具体动作建议；
5. **停止** ⇒ `job:stop`（作业立刻 `cancelled` 并打断动作）；**重试** ⇒ `job:retry`
   （开**新作业**，`第 N 次` 与上次原因都还在，不会把旧终态改回 running）。
