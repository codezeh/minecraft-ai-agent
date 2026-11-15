import settings from './settings.js';
// ★ R10 环拆解①：containsCommand 从叶子模块取，**不再** import './commands/index.js'。
//   原来那条链是 index → actions → conversation → index（本文件的第 305 行要用 containsCommand）。
//   下沉后的形状是 conversation → command_core ← index，谁也不绕回谁。
import { containsCommand } from './commands/command_core.js';
// ★ R10 环拆解②：发消息走「接线叶子」，**不再** import './mindserver_proxy.js'。
//   原来 conversation → proxy（发）与 proxy → conversation（收：chat-message / agents-status）
//   是一对，环成对出现；第 4 条环还经 full_state 绕了一圈。
//   叶子只持有 socket 引用与两个方向的事件名，business 逻辑仍在 proxy 与这里。
import { sendBotChat } from './mindserver_wire.js';

/**
 * ★ R6 #12：把「当前在飞操作」折算成模型层可用的取消信号。
 *
 * 与 history.js / coder.js / vision_interpreter.js 里的同名函数**逐字一致**——
 * 刻意重复而不是抽公共模块：这三处都在 agent 热路径上，抽出去会新增一层
 * import 关系，而仓里的「前缀 import 规矩」与本文件的依赖方向都不希望如此。
 * 若将来要合并成一份，请三处一起改，别只改一处。
 */
function operationCallOpts(agent) {
    const op = agent?.currentOperation ?? null;
    if (!op) return {};
    return {
        signal: op.ac?.signal ?? null,
        deadline: op.deadline ?? null,
        operationId: op.id,
    };
}

let agent;
let agent_names = [];
let agents_in_game = [];

/**
 * ★★★ R11 CORE-02：接住一次「fire-and-forget 的模型回合」。
 *
 * 本文件有 3 处 `agent.handleMessage(...)` 裸调用（`setInterval` / `setTimeout` /
 * `_handleFullInMessage` 里），外加 `Conversation.end()` 里一次裸 `history.add(...)`。
 * 它们都不在能 await 的上下文里，而 `handleMessage` 是 async ⇒ 一次 reject 就是
 * unhandled rejection；agent 子进程原先没有 process 级兜底（agent.js 顶部现在装了，
 * 但那只是网）⇒ 整个进程被 Node 的默认策略带走。
 *
 * 为什么在本文件另写一份而不调 `agent.guardTurn()`：与 `operationCallOpts` 同样的理由
 * （见文件头 R6 #12 的注释）—— 这几处在 agent 热路径上，且**本文件不能反向依赖
 * agent.js 的方法**（离线用例里 `agent` 常是假对象）。三处实现要一起改，别只改一处。
 *
 * @param {string} label 哪一处（进日志）
 * @param {() => any} run 真正发起调用的 thunk
 * @returns {any|null} 原返回值；同步抛错时 null
 */
function _safeTurn(label, run) {
    try {
        const p = typeof run === 'function' ? run() : run;
        if (p && typeof p.catch === 'function') {
            void p.catch((e) => {
                console.warn(`[convo] ${label} 失败（已兜住，进程继续运行）：${e?.stack ?? e}`);
            });
        }
        return p;
    } catch (e) {
        console.warn(`[convo] ${label} 同步抛错（已兜住，进程继续运行）：${e?.stack ?? e}`);
        return null;
    }
}

class Conversation {
    constructor(name) {
        this.name = name;
        this.active = false;
        this.ignore_until_start = false;
        this.blocked = false;
        this.in_queue = [];
        this.inMessageTimer = null;
    }

    reset() {
        this.active = false;
        this.ignore_until_start = false;
        this.in_queue = [];
        this.inMessageTimer = null;
    }

    end() {
        this.active = false;
        this.ignore_until_start = true;
        this.inMessageTimer = null;
        const full_message = _compileInMessages(this);
        if (full_message.message.trim().length > 0)
            // ★ R11 CORE-02（相邻点）：`history.add` 是 async，原来裸调用。
            //   end() 是同步方法（由 `endConversation`/`endAllConversations` 调），
            //   接不了 await，只能显式接住 rejection。
            _safeTurn('会话记录落盘', () => agent.history.add(this.name, full_message.message));
        // add the full queued messages to history, but don't respond

        if (agent.last_sender === this.name)
            agent.last_sender = null;
    }

    queue(message) {
        this.in_queue.push(message);
    }
}

const WAIT_TIME_START = 30000;
/**
 * ★ R11 CORE-13：催prompt 阈值的**上限**（5 分钟）。
 *
 * 为什么要封顶：`wait_time_limit` 每触发一次就翻倍，没有上限时几小时后阈值到小时级，
 * 于是"对方没回应"这条唯一的自救提示**永远不会再发生** —— 会话静默挂着，与断线分支
 * （固定 10s 定时器）的节奏也彻底脱节。5 分钟是"明显异常但还不算刷屏"的量级。
 */
const MAX_WAIT_TIME_LIMIT = 5 * 60_000;
class ConversationManager {
    constructor() {
        this.convos = {};
        this.activeConversation = null;
        this.awaiting_response = false;
        this.connection_timeout = null;
        this.wait_time_limit = WAIT_TIME_START;
    }

    initAgent(a) {
        agent = a;
    }

    _getConvo(name) {
        if (!this.convos[name])
            this.convos[name] = new Conversation(name);
        return this.convos[name];
    }

    _startMonitor() {
        clearInterval(this.connection_monitor);
        let wait_time = 0;
        let last_time = Date.now();
        this.connection_monitor = setInterval(() => {
            if (!this.activeConversation) {
                this._stopMonitor();
                return; // will clean itself up
            }

            let delta = Date.now() - last_time;
            last_time = Date.now();
            let convo_partner = this.activeConversation.name;

            if (this.awaiting_response && agent.isIdle()) {
                wait_time += delta;
                if (wait_time > this.wait_time_limit) {
                    // ★ R11 CORE-02 ④：`setInterval` 回调里裸调 async 的 handleMessage。
                    //   这里 reject 了没有任何人接 ⇒ 整个 agent 进程死。
                    _safeTurn('会话超时催prompt', () => agent.handleMessage('system', `${convo_partner} hasn't responded in ${this.wait_time_limit/1000} seconds, respond with a message to them or your own action.`, null, { internal: true }));
                    wait_time = 0;
                    // ★ R11 CORE-13（2026-11-15）：翻倍必须**封顶**。
                    //   原来是 `this.wait_time_limit *= 2` 无上限：30s→60→120→…→∞，
                    //   几小时后阈值到小时级，"她该回一句了"的催prompt **事实上永不发生**，
                    //   会话就静默挂着（而断线分支仍靠 10s 定时器，二者节奏完全脱节）。
                    //   封顶 5 分钟：既不会刷屏，也不会静默失效。
                    this.wait_time_limit = Math.min(this.wait_time_limit * 2, MAX_WAIT_TIME_LIMIT);
                }
            }
            else if (!this.awaiting_response){
                this.wait_time_limit = WAIT_TIME_START;
                wait_time = 0;
            }

            if (!this.otherAgentInGame(convo_partner) && !this.connection_timeout) {
                this.connection_timeout = setTimeout(() => {
                    if (this.otherAgentInGame(convo_partner)){
                        this._clearMonitorTimeouts();
                        return;
                    }
                    if (!agent.self_prompter.isPaused()) {
                        this.endConversation(convo_partner);
                        // ★ R11 CORE-02 ⑤：`setTimeout` 回调里裸调 async 的 handleMessage。
                        _safeTurn('对方掉线提示回合', () => agent.handleMessage('system', `${convo_partner} disconnected, conversation has ended.`, null, { internal: true }));
                    }
                    else {
                        this.endConversation(convo_partner);
                    }
                }, 10000);
            }
        }, 1000);
    }

    _stopMonitor() {
        clearInterval(this.connection_monitor);
        this.connection_monitor = null;
        this._clearMonitorTimeouts();
    }

    _clearMonitorTimeouts() {
        this.awaiting_response = false;
        clearTimeout(this.connection_timeout);
        this.connection_timeout = null;
    }

    async startConversation(send_to, message) {
        const convo = this._getConvo(send_to);
        convo.reset();
        
        if (agent.self_prompter.isActive()) {
            await agent.self_prompter.pause();
        }
        if (convo.active)
            return;
        convo.active = true;
        this.activeConversation = convo;
        this._startMonitor();
        this.sendToBot(send_to, message, true, false);
    }

    startConversationFromOtherBot(name) {
        const convo = this._getConvo(name);
        convo.active = true;
        this.activeConversation = convo;
        this._startMonitor();
    }

    sendToBot(send_to, message, start=false, open_chat=true) {
        if (!this.isOtherAgent(send_to)) {
            console.warn(`${agent.name} tried to send bot message to non-bot ${send_to}`);
            return;
        }
        const convo = this._getConvo(send_to);
        
        if (settings.chat_bot_messages && open_chat)
            agent.openChat(`(To ${send_to}) ${message}`);
        
        if (convo.ignore_until_start)
            return;
        convo.active = true;
        
        const end = message.includes('!endConversation');
        const json = {
            'message': message,
            start,
            end,
        };

        this.awaiting_response = true;
        sendBotChat(send_to, json);
    }

    async receiveFromBot(sender, received) {
        const convo = this._getConvo(sender);

        if (convo.ignore_until_start && !received.start)
            return;

        // check if any convo is active besides the sender
        if (this.inConversation() && !this.inConversation(sender)) {
            this.sendToBot(sender, `I'm talking to someone else, try again later. !endConversation("${sender}")`, false, false);
            this.endConversation(sender);
            return;
        }

        if (received.start) {
            convo.reset();
            this.startConversationFromOtherBot(sender);
        }

        this._clearMonitorTimeouts();
        convo.queue(received);
        
        // responding to conversation takes priority over self prompting
        if (agent.self_prompter.isActive()){
            await agent.self_prompter.pause();
        }
    
        // ★ T32：本方法是 async 的、`_scheduleProcessInMessage` 也是 async 的 →
        //   **真的该 await**（"排定什么时候回复"就是这一步的语义），不是 fire-and-forget。
        await _scheduleProcessInMessage(sender, received, convo);
    }

    responseScheduledFor(sender) {
        if (!this.isOtherAgent(sender) || !this.inConversation(sender))
            return false;
        const convo = this._getConvo(sender);
        return !!convo.inMessageTimer;
    }

    isOtherAgent(name) {
        return agent_names.some((n) => n === name);
    }

    otherAgentInGame(name) {
        return agents_in_game.some((n) => n === name);
    }
    
    updateAgents(agents) {
        agent_names = agents.map(a => a.name);
        agents_in_game = agents.filter(a => a.in_game).map(a => a.name);
    }

    getInGameAgents() {
        return agents_in_game;
    }
    
    inConversation(other_agent=null) {
        if (other_agent)
            return this.convos[other_agent]?.active;
        return Object.values(this.convos).some(c => c.active);
    }
    
    /**
     * ★★★ R11 CORE-01（2026-11-15）：结束一条会话。
     *
     * 缺陷原貌（r11 校准行号 `conversation.js:254-259`）：
     * ```js
     * if (this.convos[sender]) {
     *     this.convos[sender].end();
     *     if (this.activeConversation.name === sender) {   // ← activeConversation 可能是 null
     * ```
     * `activeConversation` 只在"某条会话被激活"时才非空，而 `convos` 里的条目**结束之后仍然留着**
     * （`end()` 只把 `active` 置 false）。于是「≥2 个会话 + 当前没有活跃会话」这个组合
     * （`!stfu` 走 `endAllConversations()` 时就是它）必然在第 2 个会话上抛
     * `TypeError: Cannot read properties of null (reading 'name')`。
     * 抛出去之后：`commands/index.js` 的 `try/finally`（无 catch）→ `handleMessage` reject
     * → `agent.js` 的裸调用 → **agent 进程被 Node 带走**。
     *
     * 现在的口径：
     *   · `activeConversation` 判空（`:257` 的判据一字未改，只补守卫）；
     *   · 没有对应会话时**返回 false**，让调用方（`_handleFullInMessage` 等）能看出"没结束任何东西"；
     *   · `end()` 自身抛错也不外抛：一个会话的记录落盘失败不该连累其它会话（见 `endAllConversations`）。
     *
     * @param {string} sender 会话对方的名字
     * @returns {boolean} 是否真的找到并结束了这条会话
     */
    endConversation(sender) {
        const convo = this.convos[sender];
        if (!convo) return false;
        try {
            convo.end();
        } catch (e) {
            // 会话收尾（含历史落盘）失败：记下来，但不许往上抛 —— 这条链的终点是进程存活。
            console.warn(`[convo] 结束会话 ${sender} 时报错（已兜住）：${e?.stack ?? e}`);
        }
        // ★ CORE-01：`activeConversation` 可能是 null（还有别的会话条目，但当前没有活跃会话）
        if (this.activeConversation && this.activeConversation.name === sender) {
            this._stopMonitor();
            this.activeConversation = null;
            if (agent.self_prompter.isPaused() && !this.inConversation()) {
                // ★ T32：`_resumeSelfPrompter` 先 sleep 5000ms 再恢复自提示 ——
                //   设计上就是"晚点再说"，**不能 await**（会把 endConversation 卡 5 秒）。
                //   但必须显式接住 rejection：漏了就是 unhandled rejection，
                //   而且一旦发生自提示**再也恢复不了**（静默）。
                _resumeSelfPrompter().catch((e) => {
                    console.warn(`[convo] 恢复自提示失败：${String(e?.message ?? e)}`);
                });
            }
        }
        return true;
    }

    /**
     * ★★★ R11 CORE-01：结束**所有**会话（`!stfu` 那条路走这里）。
     *
     * 原来是一个 `for...in` 里直接 `this.endConversation(sender)`：**任何**一个会话抛错
     * 都会中断整个循环，剩下的会话永远结束不掉（`active` 还是 true ⇒ 之后她还以为自己
     * 在跟人聊天），而且异常还会一路冒到 `handleMessage`。
     *
     * 现在每个会话**独立兜错**：一个失败只少结束一个，其余照常结束，循环一定跑完。
     *
     * @returns {{ended: number, failed: string[]}} 便于调用方/用例断言"都处理到了"
     */
    endAllConversations() {
        const failed = [];
        let ended = 0;
        // for...of Object.keys 而不是 for...in：不会走到原型链上的键（`constructor` 之类）
        for (const sender of Object.keys(this.convos)) {
            try {
                if (this.endConversation(sender)) ended++;
            } catch (e) {
                failed.push(sender);
                console.warn(`[convo] 结束会话 ${sender} 失败（已跳过，继续结束其余会话）：${e?.stack ?? e}`);
            }
        }
        try {
            if (agent.self_prompter.isPaused()) {
                // ★ 同上（T32）：不 await（会卡 5 秒），但必须接住 rejection
                _resumeSelfPrompter().catch((e) => {
                    console.warn(`[convo] 恢复自提示失败：${String(e?.message ?? e)}`);
                });
            }
        } catch (e) {
            console.warn(`[convo] 检查自提示状态失败（已兜住）：${e?.stack ?? e}`);
        }
        return { ended, failed };
    }

    forceEndCurrentConversation() {
        if (this.activeConversation) {
            let sender = this.activeConversation.name;
            this.sendToBot(sender, '!endConversation("' + sender + '")', false, false);
            this.endConversation(sender);
        }
    }
}

const convoManager = new ConversationManager();
export default convoManager;

/*
This function controls conversation flow by deciding when the bot responds.
The logic is as follows:
- If neither bot is busy, respond quickly with a small delay.
- If only the other bot is busy, respond with a long delay to allow it to finish short actions (ex check inventory)
- If I'm busy but other bot isn't, let LLM decide whether to respond
- If both bots are busy, don't respond until someone is done, excluding a few actions that allow fast responses
- New messages received during the delay will reset the delay following this logic, and be queued to respond in bulk
*/
const talkOverActions = ['stay', 'followPlayer', 'mode:']; // all mode actions
const fastDelay = 200;
const longDelay = 5000;
async function _scheduleProcessInMessage(sender, received, convo) {
    if (convo.inMessageTimer)
        clearTimeout(convo.inMessageTimer);
    let otherAgentBusy = containsCommand(received.message);

    const scheduleResponse = (delay) => convo.inMessageTimer = setTimeout(() => _processInMessageQueue(sender), delay);

    if (!agent.isIdle() && otherAgentBusy) {
        // both are busy
        let canTalkOver = talkOverActions.some(a => agent.actions.currentActionLabel.includes(a));
        if (canTalkOver)
            scheduleResponse(fastDelay);
        // otherwise don't respond
    }
    else if (otherAgentBusy)
        // other bot is busy but I'm not
        scheduleResponse(longDelay);
    else if (!agent.isIdle()) {
        // I'm busy but other bot isn't
        let canTalkOver = talkOverActions.some(a => agent.actions.currentActionLabel.includes(a));
        if (canTalkOver) {
            scheduleResponse(fastDelay);
        }
        else {
            // ★ R6 #12（2026-11-10）：补上最后一个未接点。
            //   t3 修了记忆摘要/代码生成/看图五个出口，但这里（"忙的时候要不要插话"）
            //   同样是一次模型调用，同样拿不到取消信号 ⇒ !stop 之后仍会跑满。
            let shouldRespond = await agent.prompter.promptShouldRespondToBot(received.message, operationCallOpts(agent));
            console.log(`${agent.name} decided to ${shouldRespond?'respond':'not respond'} to ${sender}`);
            if (shouldRespond)
                scheduleResponse(fastDelay);
        }
    }
    else {
        // neither are busy
        scheduleResponse(fastDelay);
    }
}

function _processInMessageQueue(name) {
    const convo = convoManager._getConvo(name);
    _handleFullInMessage(name, _compileInMessages(convo));
}

function _compileInMessages(convo) {
    let pack = {};
    let full_message = '';
    while (convo.in_queue.length > 0) {
        pack = convo.in_queue.shift();
        full_message += pack.message;
    }
    pack.message = full_message;
    return pack;
}

function _handleFullInMessage(sender, received) {
    console.log(`${agent.name} responding to "${received.message}" from ${sender}`);
    
    const convo = convoManager._getConvo(sender);
    convo.active = true;

    let message = _tagMessage(received.message);
    // BOT-001：这里 sender 被换成 'system' 后，必须由**代码**声明 internal，
    // 不能再指望"名字叫 system 就算内部"（玩家可以叫 system）。
    let from_system = false;
    if (received.end) {
        convoManager.endConversation(sender);
        message = `Conversation with ${sender} ended with message: "${message}"`;
        sender = 'system'; // bot will respond to system instead of the other bot
        from_system = true;
    }
    else if (received.start)
        agent.shut_up = false;
    convo.inMessageTimer = null;
    // ★ R11 CORE-02 ⑥：`_handleFullInMessage` 是**同步**函数（`setTimeout` 回调直接调它），
    //   而 `handleMessage` 是 async ⇒ 原来裸调用，一次 reject 就是进程死。
    _safeTurn('bot 间对话回合', () => agent.handleMessage(sender, message, null, from_system ? { internal: true } : {}));
}


function _tagMessage(message) {
    return "(FROM OTHER BOT)" + message;
}

async function _resumeSelfPrompter() {
    await new Promise(resolve => setTimeout(resolve, 5000));
    if (agent.self_prompter.isPaused() && !convoManager.inConversation()) {
        agent.self_prompter.start();
    }
}
