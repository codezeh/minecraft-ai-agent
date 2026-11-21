/**
 * 本地「固定回复」的 OpenAI 兼容模型服务（E2E 用的 stub 模型）。
 *
 * 为什么要有它（t7 真机回归的用户取舍）：
 *   用户明确要求「模型回复用固定输入（stub），让这条测试测的是游戏与任务行为，
 *   而不是模型这次答得怎么样」。
 *   做法**不是**在 `src/models/` 里加一个假适配器（那是产品代码，会被线上启动路径看见），
 *   而是在**本机**起一个 OpenAI 兼容的 HTTP 端点，让真实适配器 `src/models/gpt.js`
 *   走它自己的「自定义 url ⇒ chat.completions」分支去请求：
 *
 *     profile.model = { api:'openai', model:'stub-fixed', url:'http://127.0.0.1:<port>/v1' }
 *
 *   这样被换掉的只有"模型说了什么"，其余（prompter → 命令解析 → 权限 → 动作层 →
 *   作业状态机 → 面板事件）全是生产路径。同时**不需要任何 API key**（端点不校验），
 *   所以「无 key 也能跑」这条要求是结构上成立的，不是靠打桩绕过去。
 *
 * 判据是**规则表**：按"最近一条用户消息里出现的短语"选一条固定回复。
 * 命中不了就走兜底一句话 —— 绝不返回随机内容，同一输入永远同一输出。
 */

import http from 'node:http';

/**
 * @param {{
 *   rules: Array<{when: RegExp, reply: string|((text:string)=>string)}>,
 *   fallback?: string,
 *   onCall?: (info:{matched:string|null, text:string}) => void,
 * }} opts
 * @returns {Promise<{url:string, port:number, calls:Array<object>, close:()=>Promise<void>}>}
 */
export async function startMockLLM({ rules = [], fallback = '嗯，我在。', onCall = null } = {}) {
    const calls = [];

    const pick = (text) => {
        for (const rule of rules) {
            if (!rule || !(rule.when instanceof RegExp)) continue;
            if (!rule.when.test(text)) continue;
            const reply = typeof rule.reply === 'function' ? rule.reply(text) : rule.reply;
            // 每个规则**重置 lastIndex**：RegExp 带 g/y 时 test() 会推进指针，
            // 同一条规则第二次就命不中了（这是 JS 的经典坑，这里显式规避）。
            rule.when.lastIndex = 0;
            return { reply: String(reply ?? ''), matched: String(rule.when) };
        }
        return { reply: fallback, matched: null };
    };

    const server = http.createServer((req, res) => {
        // 只实现 E2E 需要的那一条：POST /v1/chat/completions
        if (req.method !== 'POST' || !/\/chat\/completions$/.test(String(req.url ?? ''))) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'mock_llm: 只支持 POST /v1/chat/completions' } }));
            return;
        }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            let payload = {};
            try { payload = JSON.parse(body || '{}'); } catch { payload = {}; }
            const messages = Array.isArray(payload.messages) ? payload.messages : [];
            // ★★ 只认**最后一条** user 消息（第 2 轮复验踩到的真坑，2026-11-21）：
            //   原来把**所有** user 消息拼起来去匹配规则，于是"记忆摘要"这类内部提示词
            //   （里面带着整段历史对话，历史里就有「砍4块木头」）也被命中 ⇒ 每 3 秒一条
            //   `!collectBlocks("木头", 4)` 被真的执行 ⇒ 木头被吃光、队列被塞满，
            //   表现为「3a 要 4 拿 6」「4a 作业早已 failed」「4b 时红时绿」。
            //   判据改成：**只有聊天回合**才可能命中 ——
            //     ① 只取最后一条 user 消息（聊天回合里它就是玩家那句话）；
            //     ② 排除摘要/记忆类提示词的标记词；
            //     ③ 长度上限：聊天消息很短，内部提示词动辄上千字符。
            const userMsgs = messages
                .filter((m) => m && (m.role === 'user' || m.role === 'human'))
                .map((m) => (typeof m.content === 'string' ? m.content : ''));
            const lastUser = userMsgs.length ? String(userMsgs[userMsgs.length - 1]) : '';
            // 内部提示词（记忆摘要 / bot 决策）的标记词。只留**强特征**：
            // 第 3 跑曾把 `summariz` 也当标记，结果把正常聊天回合一起排除了（"跟着我"没命中）。
            const INTERNAL_MARKERS = /Old Memory:|Recent conversation:|TO_SUMMARIZE|Summarize your old memory|Decide by outputting/i;
            // 聊天回合的提示词可能很长（含记忆/背包/文档），但**玩家那句话在末尾**。
            // 所以只拿最后 400 字符去匹配规则，而不是拿整段（也避免历史里的旧句子被误命中）。
            const tail = lastUser.slice(-400);
            const isChatTurn = lastUser.length > 0 && !INTERNAL_MARKERS.test(lastUser);
            const userText = isChatTurn ? tail : '';
            const { reply, matched } = pick(userText);
            calls.push({ at: Date.now(), matched, userChars: userText.length, userLen: lastUser.length, reply: reply.slice(0, 200) });
            try { onCall?.({ matched, text: userText }); } catch { /* 观测回调不许影响服务 */ }

            const out = {
                id: 'chatcmpl-mock-' + calls.length,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model: String(payload.model ?? 'stub-fixed'),
                choices: [{
                    index: 0,
                    message: { role: 'assistant', content: reply },
                    finish_reason: 'stop',
                }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            };
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(out));
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;

    return {
        url: `http://127.0.0.1:${port}/v1`,
        port,
        calls,
        close: () => new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        }),
    };
}
