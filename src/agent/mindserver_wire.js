/**
 * agent ⇄ mindserver 的**接线叶子**（R10：环依赖拆解）。
 *
 * 为什么单独一层：
 *   `mindserver_proxy.js` 是 agent 进程这条 socket 的「协议客户端」：它建立连接、
 *   注册几十个事件处理器，其中两个（`chat-message` / `agents-status`）要喂给
 *   `conversation.js` 的 convoManager —— 所以 proxy → conversation。
 *   而 `conversation.js` 说话又必须经由这条 socket（`chat-message`）—— 所以 conversation → proxy。
 *   两边都是**真实运行时需要**，不是"只想复用个纯函数"，直接下沉不出东西来。
 *   第 4 条环还多绕一个 `library/full_state.js`（proxy → full_state → conversation → proxy）。
 *
 * 解法（依赖倒置，最小号的那种）：把「这条 socket 是谁」这件事抽成本叶子。
 *   · proxy 连上之后 `bindSocket(socket)`，之后照旧自己 emit 各种事件；
 *   · conversation 只调 `sendBotChat()`，根本不需要认识 proxy。
 *   于是依赖方向变成 conversation → wire ← proxy：环消失，而"谁能发什么"仍然只有一个真相
 *   （事件名只在本文件出现一次）。
 *
 * 为什么不是"运行时注册回调"（`setSender(fn)` / provider 表）：
 *   agent 是**独立子进程**，任何"父进程注册、子进程使用"或"谁先加载谁注册"的写法
 *   都会在某种加载顺序下静默失效（R9 已经踩过一次，见 docs/audit-r9）。
 *   这里只有**一处赋值**（socket 建立后立刻 bind），且缺 socket 时**大声报错**，
 *   不会安静地把消息丢掉。
 *
 * 本模块不 import 任何业务模块（纯叶子）；它只认事件名，不认业务。
 *
 * 变异验证（`tools/module_cycle_unit.mjs` 会拦）：
 *   把 `conversation.js` 的 import 改回 `'./mindserver_proxy.js'`，
 *   第 3、4 条环会立刻重新出现。
 */

/**
 * 当前这条 agent 连接（socket.io 的 Socket 实例；未连上/已拔线时为 null）。
 * 刻意不写 JSDoc 的 import 类型注解：仓里的环检测是**纯文本扫**，
 * 注释里出现 import(...) 会被当成真的依赖（R9 也踩过同类误报）。
 */
let socket = null;

/**
 * 绑定这条 agent 连接（由 `mindserver_proxy.connect()` 在 socket 建好后立即调用）。
 *
 * 幂等：重连不会换 socket 实例，重复 bind 同一个对象是无害的。
 * 传 null 用来在测试里"拔线"。
 *
 * @param {object|null} s
 */
export function bindSocket(s) {
    socket = s;
}

/** 当前是否有连接可供发送（给调用方/自检用，不要用它替代错误处理）。 */
export function hasSocket() {
    return !!socket;
}

/**
 * 把一条 bot 间对话发给 mindserver（由它转发给目标 agent）。
 *
 * 缺 socket 时**抛错**而不是静默丢弃：这条消息是"两个 bot 在对话"，
 * 丢了表现为"对面一直不回"，是最难查的一类静默失败（R9 教训）。
 *
 * @param {string} agentName 目标 agent 名
 * @param {{message: string, start: boolean, end: boolean}} json
 */
export function sendBotChat(agentName, json) {
    if (!socket) {
        throw new Error('[conversation] 还没连上 MindServer，无法发送 bot 间消息'
            + `（目标 ${agentName}）—— 这不是可忽略的抖动，请检查连接建立顺序`);
    }
    if (!socket.connected) {
        // 断线期间发出去的消息会被 socket.io 丢弃（不走队列）。明说，别让它变成"她不回话"。
        console.warn(`[conversation] 与 MindServer 的连接已断，发往 ${agentName} 的消息可能丢失`);
    }
    socket.emit('chat-message', agentName, json);
}
