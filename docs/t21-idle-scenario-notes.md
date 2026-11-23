# t21 —— 空闲不自造板单：收编成正式 e2e 场景

## 一句话

t20 的临时探针收编为正式场景 `-Scenario idle`，**双向断言**（默认零自造 / 对照自造>0），
真机 19/19 exit 0；firstnight 不受影响（38/38 + 52/52 exit 0）。

## 交付

| 文件 | 说明 |
| --- | --- |
| `scripts/e2e.ps1` | 新增 `idle` 场景：`Invoke-IdleScenario` + ValidateSet + 调度 + 帮助文本；`all` 纳入 idle |
| `mindcraft/tools/e2e_idle_guard.mjs` | 探针本体（从 `data/tmp/t20/idle_probe.mjs` 收编，改为一次跑 off→on 两模式） |

## 为什么必须改名（船长点出的坑）

`mindcraft/.gitignore:73` 有规则 `*_probe.mjs`（拦"临时探针"）。原名 `e2e_idle_probe.mjs`
**正好命中** ⇒ 文件永远进不了库，而 `git status` 还显示干净 —— 这正是 t21 要消灭的"证据蒸发"，
只是换了个地方蒸发。

自证（两条命令的实际输出）：

```
$ git -C mindcraft check-ignore -v tools/e2e_idle_guard.mjs
（无输出 = 未被忽略）

$ git -C mindcraft status --porcelain
?? tools/e2e_idle_guard.mjs
```

未改 `.gitignore`（它拦的是别人的临时探针，动它会连带打开别的口子）。

## 双向断言（这是本场景的立身之本）

只验"默认零自造"会让**调度器被改死、什么都不发生**也变绿 —— 那种绿毫无价值。

| 模式 | 断言 | 真机实测 |
| --- | --- | --- |
| 默认（`MC_IDLE_SELF_JOBS` **未设**） | 板上 0 张 / 自造 0 张 / `executing code` 0 次 | 0 张（20 次采样全 0）、自造 +0、`executing code` **0** |
| 对照（`MC_IDLE_SELF_JOBS=1`） | 自造 ≥1 张 / `executing code` > 0 | 板上 1→6、自造 **+5**、`executing code` **7** |

对照跑出的指纹与修前用户反馈完全一致：
`obtain(source=self, why=idle-need:no-basic-tool)` + `mine×2` + `craft×3`。

判据来源（可判定，不靠"看起来没动"）：
- 板库 SQLite `jobs` 表快照（行数 / `source='self'` / `why LIKE 'idle-need%'`）；
- `agent.log` 里 `executing code` 的出现次数（修前每 3 秒一次，60 秒≈20 次）。

## `-Scenario all` 语义

现在是 `claims / restart / chest / idle`。

- **纳入 idle**：约 4 分钟（起服 + 两个 60 秒观察窗），成本与 chest 同量级；
  它守的是**用户可见行为**（挂机时她不再自己跑去挖矿），而单测只覆盖纯函数。
- **仍不含 firstnight**：要额外起 agent、跑冷备与三维度校验，且会产出备份产物，明显更重。

## 隔离

运行目录 `data/tmp/e2e/idle`（模板世界副本），端口 `25566 / 25576 / 18093`；
`MC_BOTS_ROOT` / `MC_WORLD_DIR` 指向运行目录；场景内有断言证明
"运行目录不在 `data/server` 下"（不碰真存档是可判定的，不是口号）。

场地先静默（`peaceful` + 关刷怪 + 白天），否则她会被怪打死，"空闲"变成"死亡→重生→捡东西"。

## 一处如实交代：firstnight 的 3a 间歇性红

期间 `firstnight` 出现 **2 次 37/38**，红的都是同一条：
`步骤3a 采集数量符合请求（要 4 块，增量应 = 4）—— 实测增量 5`。

**判定为既有间歇性产品波动，不是本次改动引入**，证据：

1. 我的 `e2e.ps1` 改动只在帮助文本 / ValidateSet / 新增 `Invoke-IdleScenario` / dispatch / `all` 列表，
   firstnight 的执行路径零改动（`git diff` 可核）；
2. 用 **HEAD 原版 `e2e.ps1`**（导出临时副本，无 idle 场景）跑对照 → **38/38 + 52/52**（3a 增量 4）；
3. 我的版本第 4 次跑 → **38/38 + 52/52**（3a 增量 4）。

同一断言历史上拿过 4 / 5 / 6 / 16 块（t7 第 15 跑拿 16），属 `!collectBlocks` 的 count 语义偏差。
**断言一行未改**（按要求不放宽）。

## 复跑

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario idle
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario firstnight
```

日志（运行目录保留时在 `data/tmp/e2e/idle/`）：
`scenario-idle.log`、`agent-idle-off.log(.err)`、`agent-idle-on.log(.err)`、`server.log`。

## 脚本卫生

`scripts/e2e.ps1` 保持 **UTF-8 BOM + CRLF**（`BOM=true, CRLF=1055, bareLF=0`，`ParseFile` → `PARSE OK`）。
PS 5.1 读无 BOM 的 UTF-8 会当 ANSI，整片中文变乱码、解析直接炸 —— 改这个文件时别把 BOM 弄丢。

## 边界

- **未 commit**（由队长统一提交后重新 stamp + 重跑发布门）。
- 改动的文件只有上表两个；临时对照副本 `scripts/_baseline_e2e_tmp.ps1` 已删除。
