# P3 任务书：service 双形态（局域网 / 远程）

> 执行者：dual-form-owner ｜ 前置：`docs/arch/00-分层设计.md` 第 5 节必读

## 背景

用户已明确后续有两种部署形态：

| 能力 | 局域网（local） | 远程（remote） |
|---|---|---|
| 世界数据（地图/存档） | 本机文件系统直读 | 远端接口 / 不可直读 |
| 任务板 board.sqlite | 本机 SQLite | 共享服务（多机同一板） |
| 服务器事实（版本/MOTD/RCON） | 读 `server.properties` + 本地 RCON | 仅 RCON / 查询协议 |

`service/` 的方法签名必须按**两形态的最大公约数**定义，实现二选一。

## 本轮范围（克制）

**只做两件事**，不要顺手实现整个远程协议：

1. **把选择器做实**：读 `config/network.json` 的部署模式（缺失/非法 ⇒ 默认 local 并留一行警告），按模式注册 `logic/<域>/local.js` 或 `remote.js`。要求：模式切换在启动时决定一次，运行中不变；启动日志打印「当前形态：local/remote」。
2. **挑一个域把 remote 的骨架打通**：建议 `board`（因为它是"多机共享同一板"最典型的诉求）。`logic/board/remote.js` 里实现**接口形状**与**明确的 NotImplemented 分支**，把"缺什么协议"写清楚（例如：需要 `GET /board/claims`、需要 websocket 订阅、需要一致的租约时钟语义）。

**不要编造远程协议**。没有真实对端时，remote 实现应该是：接口齐全、调用即抛出带原因的 `NotImplementedError`，且错误信息里写明"需要哪些端点/字段才能实现"。

## 必须守住的

- **local 路径行为零变化**：默认形态是 local，所以现有用户感知不到任何变化。任何 local 实现的改动都视为回归。
- **不引入新依赖**（HTTP 客户端用 node 内置 `fetch`）。
- **配置缺省安全**：`network.json` 缺字段 / 写错 / 读不到 ⇒ 回落 local + 警告，不许抛异常启动失败。这与你上一轮 `SEC-02` 的"缺 Node 就明确失败"不同——那是安全收敛，这是可用性回落，方向相反，别混。

## 验收

1. `network.json` 两种取值各启动一次（`-DryRun` 或最小夹具），断言：注册的是对应实现、启动日志打印形态 local/remote。
2. local 形态：`unit_all 165/165`、`ops-regression ALL PASS`。
3. remote 形态：调用该域任一方法 ⇒ 抛 `NotImplementedError` 且 message 含缺失协议清单；**不许**静默返回空对象（那会被上层当成功）。
4. 配置缺失/非法三例（无文件、空对象、`mode:"xxx"`）⇒ 全部回落 local 且各留一行警告。

## 产出

- `service/index.js`（选择器）+ `logic/board/remote.js`（骨架 + NotImplemented）
- 台账：`docs/audit-r11/fix-probe-rest.md` 追加「P3 service 双形态」小节，含形态选择证据、remote 缺失协议清单、配置回落三例输出
