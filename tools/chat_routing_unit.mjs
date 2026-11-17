/**
 * 公频接话判据的单测（纯函数，零依赖、毫秒级）。
 *
 * 覆盖用户决策 ③「多 bot 时按名字路由」的全部边界。
 * 之所以用单测而不是真机：真机要两只 bot + 真人在公频说话，
 * 而 RCON 的 `say` 消息源是 `Rcon`、走 whisper 路径，压根到不了这条判据。
 */
import { shouldRespondToPublicChat } from '../src/model/chat_routing.js';

let pass = 0; let fail = 0;
const cases = [];

function check(name, actual, expected) {
    const ok = actual === expected;
    cases.push({ name, ok, actual, expected });
    if (ok) { pass++; console.log(`PASS ${name}`); } else { fail++; }
}

// ── 单 bot：所有公频都接（保持原行为，不能让单机用户感觉变差）──
check('单 bot（0 个其他 agent）⇒ 接任何公频', shouldRespondToPublicChat({ myName: 'deepseek', message: '你好', otherAgentsOnline: 0 }), true);
check('单 bot + 空消息 ⇒ 仍接（原行为就是全接）', shouldRespondToPublicChat({ myName: 'deepseek', message: '', otherAgentsOnline: 0 }), true);
check('单 bot + 名字为空 ⇒ 仍接', shouldRespondToPublicChat({ myName: '', message: '你好', otherAgentsOnline: 0 }), true);

// ── 多 bot：只接点名的 ──
check('多 bot + 消息含我名字 ⇒ 接', shouldRespondToPublicChat({ myName: 'deepseek', message: 'deepseek 帮我挖石头', otherAgentsOnline: 1 }), true);
check('多 bot + 消息不含我名字 ⇒ 不接', shouldRespondToPublicChat({ myName: 'deepseek', message: 'probe2 过来一下', otherAgentsOnline: 1 }), false);
check('多 bot + 不区分大小写 ⇒ 接', shouldRespondToPublicChat({ myName: 'deepseek', message: 'DeepSeek 你好', otherAgentsOnline: 1 }), true);
check('多 bot + 带 @ 前缀 ⇒ 接（就是普通子串）', shouldRespondToPublicChat({ myName: 'probe2', message: '@probe2 在吗', otherAgentsOnline: 2 }), true);
check('多 bot + 名字是别人名字的一部分 ⇒ 按子串算接', shouldRespondToPublicChat({ myName: 'probe', message: 'probe2 你好', otherAgentsOnline: 1 }), true);

// ── 多 bot 的 fail-closed 边界 ──
check('多 bot + 空消息 ⇒ 不接', shouldRespondToPublicChat({ myName: 'deepseek', message: '', otherAgentsOnline: 1 }), false);
check('多 bot + 我的名字为空 ⇒ 不接（否则人人都命中）', shouldRespondToPublicChat({ myName: '', message: '你好', otherAgentsOnline: 1 }), false);
check('多 bot + message 是 undefined ⇒ 不接', shouldRespondToPublicChat({ myName: 'deepseek', otherAgentsOnline: 1 }), false);
check('多 bot + 名字有前后空格 ⇒ 裁掉后仍能命中', shouldRespondToPublicChat({ myName: ' deepseek ', message: 'deepseek 你好', otherAgentsOnline: 1 }), true);

// ── otherAgentsOnline 的类型容错（调用方传的是 getNumOtherAgents()，可能是数字或布尔）──
check('otherAgentsOnline=true（布尔）⇒ 按多 bot 处理', shouldRespondToPublicChat({ myName: 'deepseek', message: 'hi', otherAgentsOnline: true }), false);
check('otherAgentsOnline="2"（字符串数字）⇒ 按多 bot 处理', shouldRespondToPublicChat({ myName: 'deepseek', message: 'hi', otherAgentsOnline: '2' }), false);
check('otherAgentsOnline=undefined ⇒ 按单 bot 处理', shouldRespondToPublicChat({ myName: 'deepseek', message: 'hi' }), true);
check('无参数调用 ⇒ 按单 bot（不崩）', shouldRespondToPublicChat(), true);

// ── 输出 ──
for (const c of cases) {
    if (!c.ok) console.log(`FAIL ${c.name} → 实际 ${JSON.stringify(c.actual)}，期望 ${JSON.stringify(c.expected)}`);
}
// ★ unit_all 靠数 PASS 行判断"有用例跑过"（passCount===0 会被判 NO_CASES_RAN）。
//   所以成功也必须打 PASS，不能只在失败时才说话。
if (fail === 0) {
    console.log(`ALL PASS: ${pass} passed`);
} else {
    console.log(`FAILED: ${pass} passed, ${fail} failed`);
    process.exit(1);
}
