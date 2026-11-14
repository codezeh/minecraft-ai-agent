# R10-W3：`src/` 的 197 条 lint 债务清零 + 给 src 建棘轮门禁

- 日期：2026-11-14
- 执行：lint-c（静态检查债务清理工程师）
- 仓库：`E:\我的世界ai\mindcraft`（子仓）
- 任务：`t3`（W3）
- 本轮不改：`src/agent/commands/{index,actions,queries}.js`、`src/agent/conversation.js`、`src/agent/mindserver_proxy.js`、`src/agent/library/full_state.js`、`src/mindcraft/{mindcraft,mindserver}.js`（W2 的文件，由 cycle-b 并行清理）
- 本轮不改：`scripts/**`、`web/**`、`package*.json`、`tools/lint_ratchet.mjs` 以外的 tools

---

## 1. 结果一句话

`npm run lint` 的 **src 部分从 197 条 → 0 条**，并且 src 第一次有了**只许降不许升的棘轮**（`node tools/lint_ratchet.mjs`，基线 0，能变红）。

| 指标 | 前 | 后 | 门禁 |
| --- | --- | --- | --- |
| `eslint src` 问题数 | **197**（187 文件） | **0**（190 文件） | `npm run lint`（exit 0） |
| 其中「属于 W3 写范围」的 | 169 | 0 | 同上 |
| 其中「W2 的 8 个共享文件」 | 28 | 0（cycle-b 并行清掉 + 我补 1 个 semi） | 同上 |
| `tools/` 问题数 | 272 | 272（**不动**，由既有棘轮守） | `lint:tools` 棘轮 |
| `node tools/lint_hard.mjs` | 通过 | 通过（no-undef 0 / no-floating-promise 0，190 文件） | 硬门 |
| `node tools/unit_all.mjs` | 165/165 | **165/165**（5 跳过） | 硬门 |
| `node tools/preflight.mjs` | 通过 | 通过 | 硬门 |
| src 棘轮 | **不存在**（盲区） | 基线 0，`0 ≤ 0` | 新增 |

---

## 2. 前后对比：按 ruleId 拆开

`npx eslint src --format json` 的实测分布（前）：

| ruleId | 前 | 后 | 处理方式 |
| --- | --- | --- | --- |
| `semi` | 102 | 0 | **真修**（机械，`eslint --fix`，逐处抽样人看） |
| `require-await` | 75 | 0 | **真修**（AST 改造，见 §4；不是删 `async` 也不是批量 disable） |
| `no-empty` | 8 | 0 | **就地说明**（块保留，加注释写清"为什么可以忽略"） |
| `no-irregular-whitespace` | 4 | 0 | **真修**（U+3000 → 半角空格，只在注释里） |
| `no-control-regex` | 3 | 0 | **就地说明**（正则不改，逐处 `eslint-disable-next-line` + 理由） |
| `no-prototype-builtins` | 2 | 0 | **真修**（`Object.prototype.hasOwnProperty.call`） |
| `no-dupe-keys` | 1 | 0 | **真修**（删的是死键，语义不变） |
| `no-fallthrough` | 1 | 0 | W2 的 `commands/actions.js`，cycle-b 清 |
| `no-useless-escape` | 1 | 0 | W2 的 `commands/queries.js`，cycle-b 清 |
| **合计** | **197** | **0** | |

### 关于任务书里写的 "no-undef 5 条"

**实测 src 里一条 `no-undef` 都没有**，5 条 `no-undef` 在 `tools/`（`tools/lint_tools_baseline.json` 里就写着 `no-undef: 5`，这 5 条是既有棘轮在守的口径）。证据是开工第一条命令的输出，按 ruleId 分组里根本没有 `no-undef` 这个键：

```
$ node node_modules/eslint/bin/eslint.js src --format json | (按 ruleId 聚合)
files 187 total 197
[["semi",102],["require-await",75],["no-empty",8],["no-irregular-whitespace",4],
 ["no-control-regex",3],["no-prototype-builtins",2],["no-fallthrough",1],
 ["no-useless-escape",1],["no-dupe-keys",1]]
```

所以任务书里那句 "no-undef 5" 应该是把 `tools/` 的 5 条混进了 src 口径（任务书同时给的 "require-await 203 / no-empty 132 / semi 103" 也是 src+tools 的合并数：src 只有 75 / 8 / 102）。**我没有为了让它"看起来归零"去加任何 global 声明** —— src 里没有可加的对象。

---

## 3. `semi`：102 → 0（87 条在本轮写范围）

做法：`eslint --fix` 逐文件跑（只跑我负责的 179 个文件，绝不碰 W2 的 8 个），然后**人工抽样复核 diff**，确认没改语义：

- 87 条新增行**全部以 `;` 结尾**（`grep '^+[^+]' diff | grep -v ';$'` 结果为空）；
- 三处"`}` 变 `};`"逐个看过，都是**赋值语句的收尾**，不是把 `if` 块变成空语句：
  - `agent.js:479` `const respondFunc = async (…) => {…}` 的收尾；
  - `lockdown.js:93` `export const makeCompartment = (endowments = {}) => {…}` 的收尾；
  - `skills.js:1283 / 3065` 是 `return {…}` / `const dir_map = {…}` 的收尾。
- 另有 1 处顺手修掉的真历史残留：`skills.js:2974` 原为
  `log(bot, \`Going to the surface at y=${y+1}.\`);\`\`;` —— 语句后面挂了**两个反引号**（一个空的模板字面量表达式）。
  `--fix` 只会给它补分号（变成 `);\`\`;`，仍然诡异），所以单独把这对多余的反引号删掉了：行为不变（空模板字面量本来就无副作用），代码不再藏一个"看起来像未闭合字符串"的坑。

剩下的 15 条 `semi` 全在 W2 的 8 个文件里，由 cycle-b 清（我另外给 cycle-b **新建**的 `src/agent/commands/command_core.js:29` 补了一个 `;`，因为那个文件不在任何人的"禁止改"名单里、而它当时是唯一一条落在盲区的 src 违规）。

---

## 4. `require-await`：75 → 0（64 条在本轮写范围）

这是本轮唯一"不能机械修"的一类，逐个判断过。**核心原则：不能改变"这个函数恒返回 Promise"的契约，也不能靠 eslint-disable 糊过去。**

### 采用的修法（两次 AST 变换，62 个函数 / 约 120 个返回点）

用 `espree`（eslint 自带的解析器）取 AST，对 eslint 报出 `require-await` 的**那 62 个函数**逐一：

1. 去掉 `async` 关键字；
2. 该函数**自己的**每个 `return X` 显式写成 `return Promise.resolve(X)`（`return;` → `return Promise.resolve();`）。
   —— "最近的函数祖先必须就是这个函数"才改，所以 `.map()/.filter()` 回调里的 `return` 一个都没被误伤；
3. 表达式体箭头：`async (b, a) => expr` → `(b, a) => Promise.resolve(expr)`；
4. **会走到函数末尾的路径**补 `return Promise.resolve();`（否则该路径从 `Promise<undefined>` 变成 `undefined`）。

第 4 条是第二轮补漏，因为第一轮只包了"已存在的 return"：`async f() { … }`（一条 return 都没有）去掉 `async` 之后会开始返回 `undefined`。用 AST 判 `alwaysReturns`（`return`/`throw` 终止；`if` 要两支都终止；`try` 要 block+catch 或 finally 终止）找出**会落空**的函数，共补 6 处：

| 位置 | 函数 | 为什么落空 |
| --- | --- | --- |
| `agent.js:1001` | `Agent.routeResponse` | 只有 `if (this.shut_up) return;` 一个早退，主路径走到底 |
| `agent.js:1127` | `bot.on('messagestr', …)` 回调 | `if` 没有 else |
| `modes.js:193 / 246 / 355 / 450` | 4 个 `update(agent)` 模式钩子 | 都是"检查完什么都不做"的兜底路径 |

结果：`Promise.resolve(...)` 是对已有 Promise 的**原样 adopt**，不额外套一层 `then`，所以 `await` / `Promise.all` / `.then()` 三种用法语义都完全不变。

### 唯一一处必须换写法的：`speak.js:68 fetchRemoteAudio`

它原来 `async`，末尾 `throw new Error('TTS Provider … is not supported.')`。去 `async` 后这行变成**同步 throw**，而调用点是这样用它的：

```js
item.ready = fetchRemoteAudio(text, model)
    .then(data => { item.audioData = data; })
    .catch(err => { item.error = err; });      // ← 靠的就是 promise 的 rejection
```

同步 throw 会从 `speak()` 里直接逃出去，`item.error` 永远不赋值 ⇒ 播放泵卡死。所以这里**不是**删 `async` 了事，而是把异常显式还原成 rejection：

```js
// ★ R10-W3：这里原先是 `throw`。本函数以前是 async，抛出 = 返回 rejected Promise；
//   去掉 async 之后必须**显式 reject** —— 调用点靠的就是 promise 的 rejection，
//   同步抛会从那里直接逃出 speak()，不进入 item.error 分支。
return Promise.reject(new Error(`TTS Provider ${prov} is not supported.`));
```

### 验证"没有别的函数有同样的坑"

专门写了一遍 AST 审计（`git show HEAD:<file>` 取原文件 ↔ 现文件按前序遍历 1:1 配对函数节点），列出"去掉 async 后**仍有未被 try 包住的 throw**"的函数：

```
$ node tmp/audit_throw.mjs          # 脚本在 tmp/（已 gitignore），逻辑见本节末
src/agent/speak.js: 函数起于原 68 / 现 68 —— 1 处**无 try 包裹**的 throw
合计 1 处需要人看
```

只有 `fetchRemoteAudio` 一处，已按上面修掉。其余 61 个函数的抛点要么不存在，要么在本函数自己的 `try/catch` 里（`ActionResult` 风格的 `fail(…)` 返回），要么调用方一律 `await`（同步抛与 reject 在 `await` 语义下等价）。

审计脚本的判据（`tmp/` 是一次性脚手架，不进版本库，所以把要害写在这里）：

- 原文件里 `node.async === true` 且（不递归进嵌套函数）没有 `AwaitExpression` 的函数，就是被改过的那批；
- 在**现在**的文件里收集这些函数自己的 `ThrowStatement`，并记录它与最近 `TryStatement` 的嵌套深度；
- `tryDepth === 0` 的 throw 就是"会逃出函数体"的 throw —— 这类在 `async` 被去掉之后会从 rejected Promise 变成同步抛。

同一套 AST 配对（按前序遍历 1:1）也是补 §4 第 4 条"收尾 return"的手段：原文件函数数必须与现文件一致，不一致就拒绝改动并要求人工确认。

### 顺带清掉的两处噪音

- `mcserver.js:12 serverInfo()`：变换生成的是 `Promise.resolve(new Promise(…))`，这里参数**本来就是 Promise**，改成直接 `return new Promise(…)`（并留一行注释说明为什么不需要再包）。
- `models/*` / 其它 `Promise.resolve(new Promise` 模式：全仓 `grep` 后只此一处。

---

## 5. 其余各类：哪些是"真修"，哪些是"就地说明"

### `no-empty` 8 → 0：全部**就地说明**（块一个都没删）

任务书要求"空 catch/空块要加注释说明为什么可以忽略（不是删掉块）"，照做：

| 位置 | 原形态 | 加的说明（要点） |
| --- | --- | --- |
| `connection_handler.js:46` | `try { sendOutputToServer(…) } catch (_) {}` | 落盘/上报是尽力而为，MindServer 不在线不能因为记日志打断 agent 主流程 |
| `connection_handler.js:68` | `catch (_) {}`（解析 kick reason 的 JSON） | reason 本来就可能不是 JSON，fallback 保持原始字符串即可 |
| `library/scaffold_cleanup.js:95` | `try { this.bot.placeBlock = this._origPlace } catch {}` | 恢复失败可忽略：`_origPlace` 只在包装成功后才非空，且下一行必置空，不会包装套包装 |
| `speak.js:197 / 203` | `try { await fs.unlink(tmpPath) } catch {}` | 临时音频可能已被 ffplay 自己删掉，unlink 失败不影响播放队列（×2） |
| `mindcraft/proc_control.js:92` | `try { sock.destroy() } catch {}` | socket 可能已被对端重置，探测结果才是唯一的返回值 |
| `sim/position_guard.js:89 / 90` | `try { bot.removeListener(…) } catch {}` | 监听器可能已被别处移除，重复移除无副作用；清理函数不该半途而废（×2） |

### `no-control-regex` 3 → 0：全部**就地说明**（正则一个字没改）

三条都是**故意的**控制字符校验/净化，不是手滑。硬改成 `new RegExp("…")` 只是把门禁绕过去（这个版本 `no-control-regex` 对字符串字面量同样会报），改字符集又会削弱校验，所以逐处 `eslint-disable-next-line no-control-regex` + 写在上一行的理由：

| 位置 | 正则 | 意图 |
| --- | --- | --- |
| `library/board_server.js:148` | `/[\s\u0000-\u001f]/` | 挡住 assignee 里"粘贴时带了换行/`\u0000`"的脏值 |
| `library/secrets_vault.js:397` | `/[\u0000-\u001f\u007f]/` | 值里不许有换行/控制字符（否则变成静默坏 key） |
| `utils/text.js:49` | `/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g` | 净化的本来是"不可见字符"（R3-4 要求），删了它就等于不净化 |

### `no-irregular-whitespace` 4 → 0：**真修，但只动注释**

`library/contract.js:35/36/38/39` 里混进了 U+3000（表意空格），全部出现在**行尾注释**的"　（暂未产出）"里。替换成半角空格，代码零改动。抽样确认：4 处都是注释，没有一处落在字符串/模板/正则里（这类默认 `skipStrings/skipRegExps/skipTemplates`，所以被报出来的一定是注释）。

### `no-dupe-keys` 1 → 0：**真修，删的是死键**

`library/flow_craft.js:405/415` 同一个对象字面量里 `count` 写了两次：

```js
return ok({
    craftedItem: itemName,
    count: produced,        // ← 删掉这行
    …
    ...(lastData ?? {}),    // 可能带 count
    count: produced,        // 本层语义压最后，别被上面覆盖
});
```

后一个（在 spread 之后）本来就会覆盖前一个，所以前一个是**死键**，删掉语义不变；保留的是带注释的那一个（它才是"count 语义压在最后"的守门人）。

### `no-prototype-builtins` 2 → 0：**真修**

- `npc/controller.js:202` `this.data.built.hasOwnProperty(goal.name)` → `Object.prototype.hasOwnProperty.call(this.data.built, goal.name)`
- `tasks/construction_tasks.js:149` `bot.hasOwnProperty('blockAt')` → `Object.prototype.hasOwnProperty.call(bot, 'blockAt')`

后者尤其该改：`bot` 是 mineflayer 实例，对象自己若带 `hasOwnProperty` 字段，原写法会直接抛 `TypeError`。

---

## 6. src 棘轮：怎么工作、为什么这么设计

### 参数化作用域，**一套实现**（不是复制第二套判据）

改的是 `tools/lint_ratchet.mjs`（任务书允许），文件头写清了取舍理由。摘要：

- **复用同一份实现**：判据（`总数` + `按 ruleId 分类`，双双"只许降不许升"）只有一份代码，两个作用域跑的是同一个函数 `countScope(cfg)`、同一段比较逻辑。复制第二套判据的后果是两边必然漂移 —— 而"同一个规则两处实现"本身就是下一轮要拆的重复所有者。
- **基线分开存**（这是选参数化而不是合并成一个数字的核心理由）：合并会串味 —— "修好一条 src，tools 的免费额度跟着涨"。而且两者归属/验收都不同：`src/` 是有主的真实代码（目标是清零），`tools/` 是 200 多个一次性探针（目标是"别再涨"）。
  - `tools/lint_tools_baseline.json`（原有，272 条，本轮未变）
  - `tools/lint_src_baseline.json`（新增）

```js
const SCOPES = {
    tools: { label: 'tools/',  eslintArgs: ['tools'],           baselinePath: …/lint_tools_baseline.json },
    src:   { label: 'src/（含 main.js，与 npm run lint 同口径）',
             eslintArgs: ['src', 'main.js'],                     baselinePath: …/lint_src_baseline.json },
};
```

`src` 的扫描范围故意是 `src` + `main.js` —— 与硬门 `npm run lint` **同一口径**，两边数出来的数字能直接对得上，不用心算差值。

用法（`npm run lint:tools` 的行为不变，只是现在默认两个作用域都查）：

```
node tools/lint_ratchet.mjs                  # 查所有作用域
node tools/lint_ratchet.mjs --scope=src      # 只查 src
node tools/lint_ratchet.mjs --update         # 把真实计数写成新上限（只在确实改善后用）
node tools/lint_ratchet.mjs --update --scope=src
```

红线细节（沿用原有实现的口径，未放宽）：
- 扫到 **0 个文件** 直接 fail —— "扫描器坏了"不许当成"干净了"；
- 拿不到可解析 JSON 直接 fail —— 不许 fake-green；
- 比较时**同时**看总数与分类：抓"总数没变但某一类暴涨"。

**当前基线是 0**（真实剩余数就是 0，不是中间态）：

```
$ node tools/lint_ratchet.mjs
  ✓ [lint:ratchet] tools/ 未超过基线（272 ≤ 272，扫 326 个文件）
  ✓ [lint:ratchet] src/（含 main.js，与 npm run lint 同口径） 未超过基线（0 ≤ 0，扫 190 个文件）
$ echo $?
0
```

### 变红证据（基线 0 下实测）

往一个 src 文件末尾临时加一条**缺分号**的语句：

```
$ printf '\nconst lintRatchetRedTest = 1\n' >> src/utils/text.js
$ node tools/lint_ratchet.mjs --scope=src ; echo "EXIT=$?"
  ✗ [lint:ratchet] src/（含 main.js，与 npm run lint 同口径） 的 lint 问题超过基线（棘轮只许降不许升）
     · 总数 0 → 1（+1）
     · semi 0 → 1（+1）
  修掉新增的问题即可。若确认是"基线本身该收紧"，跑：
     node tools/lint_ratchet.mjs --update --scope=src
  （--update 会把当前**包含新增问题**的数字写成新上限 —— 只在确实改善后用）
EXIT=1
```

全作用域跑一遍，确认**只有 src 红、tools 仍是绿**（作用域互不串味）：

```
$ node tools/lint_ratchet.mjs ; echo "EXIT=$?"
  ✓ [lint:ratchet] tools/ 未超过基线（272 ≤ 272，扫 326 个文件）

  ✗ [lint:ratchet] src/（含 main.js，与 npm run lint 同口径） 的 lint 问题超过基线（棘轮只许降不许升）
     · 总数 0 → 1（+1）
     · semi 0 → 1（+1）

  修掉新增的问题即可。若确认是"基线本身该收紧"，跑：
     node tools/lint_ratchet.mjs --update --scope=src
  （--update 会把当前**包含新增问题**的数字写成新上限 —— 只在确实改善后用）

EXIT=1
```

还原后回到绿：

```
$ cp tmp/text.js.pre_red src/utils/text.js
$ node tools/lint_ratchet.mjs ; echo "EXIT=$?"
  ✓ [lint:ratchet] tools/ 未超过基线（272 ≤ 272，扫 326 个文件）
  ✓ [lint:ratchet] src/（含 main.js，与 npm run lint 同口径） 未超过基线（0 ≤ 0，扫 190 个文件）
EXIT=0
```

> 上面三段都是终端真实回放（`--scope=src` / 全作用域 / 还原后），不是手写示意：还原用的是 `cp` 回来的原文，`git diff src/utils/text.js` 只剩"控制字符正则那两行 disable 注释"，证明临时语句和它一起被干净地撤掉了。

---

## 7. 完整验证回放

```
$ cd E:\我的世界ai\mindcraft

# 1) 硬门：src + main.js 全绿
$ npm run lint                 # = eslint src main.js
（无输出 = exit 0）              # 197 → 0

# 2) 硬门：本项目两个"必须为 0"的指标
$ node tools/lint_hard.mjs
  ✓ [lint:hard] no-undef = 0 · no-floating-promise = 0（扫 190 个文件）

# 3) 棘轮（含新加的 src 作用域）
$ node tools/lint_ratchet.mjs
  ✓ [lint:ratchet] tools/ 未超过基线（272 ≤ 272，扫 326 个文件）
  ✓ [lint:ratchet] src/（含 main.js，与 npm run lint 同口径） 未超过基线（0 ≤ 0，扫 190 个文件）

# 4) 单测不许降
$ node tools/unit_all.mjs
  …
  165/165 个脚本通过，5 个跳过        # 与基线一致（本轮没有降）
```

### 一条必须说明的观察：`unit_all` 在多 agent 并行时会"抖"

本轮收官时同一份代码连跑了 4 次 `unit_all`：**165/165 ✅ / 160-161-165 之间抖动**。抖动时失败的是**随机几个**脚本（第一次是 `identity_authority_unit / identity_binding_unit / idle_fakeclock_unit / job_budget_unit / llm_usage_unit`，第二次换成 `warehouse_build_unit / wiring_events_read_unit / wiring_federation_unit / wiring_flow_reserve_unit`），特征高度一致：

- 单独跑、以及带着批处理那个 env（`FAKE_BOT_NOTICE_STDOUT=1`）单独跑，**全部 exit 0、全 PASS**；
- 抖动时那几条在批处理日志里**一条输出都没有**（`unit_all` 只回放子进程的 stdout，stderr 被吞掉），即不是断言失败而是**进程在 import 阶段就挂了**。

结论：这是**并行写盘/临时目录争用**导致的瞬时现象（同目录还有别的 agent 在跑测试、写 `src/`、写 `tmp/`），不是本轮改动引入的回归 —— 干净窗口里两次都是 **165/165 / exit 0**（22:31 与 22:44）。给验证波次的建议：跑 `unit_all` 前先确认没有别的 agent 在写 `src/`；若再遇到"某脚本 0 输出 + exit 1"，先单独复跑一次再判回归。

# 5) 启动自检
$ node tools/preflight.mjs
  …
  启动自检通过（含函数体冒烟测试）。

# 6) 全仓口径（确认 tools/ 没被我碰）
$ npx eslint src main.js tools --format json | (按顶层目录聚合)
{ 'main.js': 0, src: 0, tools: 272 }
```

---

## 8. 变更清单（按规则归类）

| 文件 | 改动 |
| --- | --- |
| `src/agent/agent.js`、`modes.js`、`history.js`、`coder.js`、`memory_bank.js`、`self_prompter.js`、`speak.js`、`vision/camera.js`、`utils/examples.js`、`utils/mcdata.js`、`tasks/*.js`、`npc/*.js`、`library/{skills,world,lockdown,contract,flow_craft,flow_escape,flow_store,flow_collect_plan,nav_hop,act_items,act_rest,atom_input_*,board_client,board_scheduler,composite_registry,skill_library,scaffold_cleanup,secrets_vault,board_server}.js`、`sim/position_guard.js`、`mindcraft/{mcserver,proc_control}.js`、`agent/connection_handler.js`、`utils/text.js`、`agent/commands/{identity,command_core}.js` | `semi` 87（自动修）、`require-await` 64（AST 改造 62 函数 + 6 处收尾 + 1 处 throw→reject）、`no-empty` 8（注释）、`no-control-regex` 3（就地 disable+理由）、`no-irregular-whitespace` 4、`no-dupe-keys` 1、`no-prototype-builtins` 2、`command_core.js` 补 1 个 semi、`skills.js:2974` 删多余反引号 |
| `tools/lint_ratchet.mjs` | 参数化作用域（`--scope=`），一套实现 + 每作用域独立基线；默认查全部；文件头补写取舍理由 |
| `tools/lint_src_baseline.json` | **新增**，基线 `total: 0` |

**没有动**：W2 的 8 个文件（除 `command_core.js` 那个分号）、`scripts/**`、`web/**`、`package*.json`、其它任何 `tools/*`、`tools/lint_tools_baseline.json`。也没有任何 `git add/commit/checkout/stash`。

---

## 9. 给下一轮的交接要点

1. **src 现在有红线了**：任何让 `eslint src main.js` 增加一条的改动都会被 `node tools/lint_ratchet.mjs` 拦下。基线是 0，没有免费额度。
2. 如果确实要临时放宽（几乎不该发生）：`--update` 是**抬**上限，必须在评审里显式说明；正常路径永远是修掉。
3. `tools/` 仍是 272（`require-await 128 / no-empty 124 / no-floating-promise 8 / no-undef 5 …`）。那 200 多个一次性探针本轮刻意不碰；要清就先按"被 main/test 引用的才能留下"做一轮收敛，再谈清零。
4. 做 `require-await` 这类改动时**必须**跑一遍"逃逸 throw"审计（本文件 §4 的脚本思路）：`async` 去掉后，抛错会从 rejected Promise 变成同步 throw，而调用点的 `.then().catch()` 或 `Promise.all([f()])` 会立刻表现为行为变化。
