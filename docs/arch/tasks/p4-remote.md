# P4 任务书：service 双形态「通水」（remote 实现）

> 前置：P0–P3 已完成。`service/` 三门面已建但**不在活路径**；`logic/*/remote.js` 全部抛
> `NotImplementedError`（board 7 条 / connection 6 条 / terrain 3 条缺口）。
> 本轮目标：让 remote 形态**真的可用**，而不是把 `NotImplementedError` 换成空实现。
>
> 必读：`docs/arch/00-分层设计.md` §5、`docs/arch/01-复核结论.md` §5（诚实边界）、
> `mindcraft/src/logic/board/remote.js` 的 `MISSING_PROTOCOL`。

## 0. 最重要的一句先写在前面

**「通水」≠「删掉 NotImplementedError」。**

现在的 `NotImplementedError` 是**正确的诚实状态**。本轮如果不能给出可验证的协议与对端，
就应该**保持抛错**，只交付协议规范与契约测试。这正是防止「假实现」的唯一办法 ——
一个返回空数组的 `listJobs` 会让上层以为「板是空的」，而不是「连不上」。

所以本任务**允许两种收尾**：
- **A（推荐）**：协议 + 参考对端 + 客户端实现 + 契约测试全通 ⇒ 双形态真可用。
- **B（可接受）**：协议 + 契约测试 + 客户端实现完成，但**没有真实对端**可验 ⇒
  remote 仍抛 `NotImplementedError`，只是消息从「缺 7 件事」改成「协议已定，缺对端部署」。
  这种收尾必须明确写进台账，不许含糊成「已实现」。

## 1. 先定协议（本任务的第一步，也是最大风险点）

必须先把 `MISSING_PROTOCOL` 的 7 条逐条**定成明确的规范**，再写代码。每条都要给出：

| 决策项 | 必须回答什么 | 举例（可覆盖，需论证） |
|---|---|---|
| 传输 | HTTP+JSON / WebSocket / 两者 | 列表与单读用 HTTP；订阅用 WebSocket（SSE 也可，但需说明为何不选） |
| 认证 | 什么凭据、放哪、怎么轮换 | 复用现有 panel token？还是独立 service token？**不许把 token 放 URL query**（会进日志） |
| 分页 | 游标形状、稳定排序、上限 | `?cursor=<opaque>&limit=<=200`，排序键必须稳定（否则翻页重复/漏） |
| 计数一致性 | counts 与 list 是否同一快照 | 要求同一 `asOf` 时间戳返回，客户端校验两者 asOf 相同才接受 |
| 订阅 | 通道、消息形状、重连语义 | `board:changed` 推送 `{asOf, kind}`；断线重连后**必须重新拉一次快照**（不能只靠增量） |
| 租约时钟 | `lease_until` 以谁的时钟为准 | **服务端时钟**。客户端只发「我要续期」，服务端回新 `lease_until`；客户端**不得**自行计算过期 |
| 离线/降级 | 连不上时各方法返回什么 | 抛 `ServiceUnavailableError`（新错误类型），**不许**返回空列表冒充「没有任务」 |

**协议要落成文件**：`docs/arch/protocol/board-remote-v1.md`。写成对端实现者能照着写服务端的程度
（请求/响应字段、状态码、错误码、示例 JSON）。这份文件是本任务的主交付物之一。

**约束**：协议里不许出现「TBD」。定不了的地方就写「本轮不做，理由 X」，并同步把
`MISSING_PROTOCOL` 对应条目改成「已定但未实现」。

## 2. 对端从哪来（决定 A 还是 B 收尾）

三条路，按成本排序，**选一条并在台账写清为什么**：

- **路 1（最省）**：`mindcraft/src/mindcraft/mindserver.js` 已有 `/api/*` HTTP 路由与 socket.io。
  在它上面加一组只读的 board 端点 + 一个订阅事件。优点：不用新服务、不用新部署；
  缺点：把「板服务」和「控制面」耦合，且多机共用时仍要各自起 mindserver。
- **路 2（中等）**：独立小服务（同仓 `mindcraft/services/board-remote/`），复用 `dao/board.js` 的 SQL。
  优点：职责清晰，多机共用一块板的语义成立；缺点：多一个进程要部署。
- **路 3（只做测试对端）**：只写一个 `tools/board_remote_stub_server.mjs`（内存实现，仅供契约测试）。
  收尾落在 B：协议与客户端都完成，但没有生产对端。

**我的建议：路 3 + 路 2 的骨架**。理由：路 3 能让契约测试真跑起来（有对端可验），
路 2 的骨架让下一轮接生产时不用重新设计；而路 1 会把控制面和安全边界搅在一起，风险最大。

## 3. 客户端实现要求

`src/logic/board/remote.js`（以及 connection/terrain 的 remote，**若时间不够可只做 board**，
但要在台账写明另外两个未做）：

1. **单次超时**：每次请求必须有超时（建议 3s），超时抛 `ServiceUnavailableError` 而不是挂住。
2. **重试**：只对**幂等**的读请求重试（GET 类），写/续期**不自动重试**（会重复执行）。
   退避带抖动，最多 3 次。
3. **错误映射**：对端 401/403 → `AuthError`；404 → 明确的「任务不存在」而非空对象；
   5xx/网络错 → `ServiceUnavailableError`；**不许**把任何错误静默成空结果。
4. **不许缓存冒充一致性**：若加本地缓存，必须带 `asOf`，且订阅到 `board:changed` 后失效。
   第一版**建议不缓存**（简单正确优先）。
5. **依赖方向**：remote 实现只能 import `model/`、`api/`、`service/`（分层规则已由 lint 强制）。

## 4. 契约测试（本轮最硬的验收）

新增 `tools/board_remote_contract_unit.mjs`，对**协议规范**做测试，而不是对某个实现：

1. 用 stub server 起一个真 HTTP/WS 端点，把 remote 客户端接上去，跑通：
   - listJobs（含分页：造 250 条，验证翻页不重不漏）
   - getJob（存在 / 不存在两种）
   - countJobs（与 list 的 asOf 一致）
   - subscribe（改一条 ⇒ 收到 `board:changed`）
   - 租约：客户端发续期，服务端回 lease_until；客户端**不自行计算**
2. **故障注入**（这条最重要，防止「假实现」）：
   - 对端不可达 ⇒ `ServiceUnavailableError`，**不是**空列表
   - 对端 500 ⇒ `ServiceUnavailableError`
   - 对端 401 ⇒ `AuthError`
   - 超时 ⇒ 在 3s 内抛出，不挂住
   - 订阅断开 ⇒ 重连后**重新拉快照**（断言确实又拉了一次 list）
3. **一致性断言**：counts 与 list 的 `asOf` 不同时，客户端必须拒绝使用（或强制重取），
   不能把两个时刻的数字混着显示。

## 5. 接进活路径（只在 A 收尾时做）

远程形态能用 ≠ 用上了。A 收尾还要：

1. `logic/assemble.js` 在 remote 形态下注册 remote 实现（已有选择器，确认走通）。
2. **找一个真实调用点**接上：建议 `agents_controller.js` 里读任务板的那条路径
   （`board_controller.js` 目前未注册，先确认它的 `listJobs` 从哪来）。
3. 演示：`deployment.mode=remote` 启动 ⇒ 日志显示 remote 实现 ⇒ 面板能取到 stub server 的板数据。
   贴启动日志与一次真实读取的证据。

## 6. 验收（缺一不可）

| 项 | 要求 |
|---|---|
| 协议文档 | `docs/arch/protocol/board-remote-v1.md` 无 TBD，含示例 JSON 与错误码表 |
| 契约测试 | `board_remote_contract_unit.mjs` 全过，**含 5 类故障注入** |
| 假实现检查 | 断言「不可达 ⇒ 抛错」；全文 grep 确认 remote 里**没有** `return []` / `return {jobs: []}` 这类默认值 |
| 分层 | `npx eslint src main.js` 0 problems（含动态 import 规则） |
| 回归 | `cd mindcraft && node tools/unit_all.mjs` ⇒ 保持 166/166（新增用例会使其变为 167+，**要在台账写明数字变化与原因**） |
| 收尾口径 | 明确写出是 A 还是 B；B 必须保留 `NotImplementedError` 并把消息改成「协议已定，缺对端部署」 |

## 7. 明确不做

- 不做多租户/权限模型（当前是单用户单面板）。若协议需要身份字段，先留字段不实现校验，并写清这是欠账。
- 不做板数据的双向同步冲突解决（多机同时改同一条的语义本轮不定，只保证「服务端是唯一写者」）。
- 不改 `local` 形态的任何行为——它是默认形态，用户不该感知到变化。

## 8. 产出

- `docs/arch/protocol/board-remote-v1.md`（协议规范）
- `mindcraft/src/logic/board/remote.js`（客户端实现）
- `mindcraft/tools/board_remote_contract_unit.mjs` + `tools/board_remote_stub_server.mjs`
- 台账 `docs/arch/03-remote.md`：走了哪条对端路线及理由、7 条协议决策逐条、A/B 收尾口径、
  未做的部分（connection/terrain 的 remote、多租户、冲突解决）、以及**故障注入的原始输出**
