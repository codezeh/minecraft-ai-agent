#!/usr/bin/env node
/**
 * `tools/api_contract_demo.mjs` —— 契约层**可读性**自检（不是又一个单测套件）。
 *
 * 为什么单独一个脚本、而不是塞进 `unit_all`：
 *   验收要求是「合法通过 / 缺字段被拒 / 类型错被拒，后两例原因**必须可读**」。
 *   这条要求本身是关于**输出**的：断言 `ok === false` 容易，断言"人能不能看懂"难。
 *   把它放进 `*_unit.mjs` 会让 `unit_all` 的用例总数从 165 变动（全员对表都要改），
 *   而它真正要守护的是"拒绝原因可读"这一条，跑法是**人看输出**。
 *   所以：独立脚本、自带 PASS/FAIL 断言（可进 CI）、名字不落在 `*_unit.mjs` 的通配里。
 *
 * 用法：
 *   cd mindcraft && node tools/api_contract_demo.mjs
 *   exit 0 = 全部符合预期；exit 1 = 有分支不符合预期（会把实际输出贴出来）
 *
 * ★ 断言口径：不只断言 `ok` 的真假，还断言**原因里出现了哪个字段路径**。
 *   因为"`(根): Invalid input`"这种原因是废的 —— 它等于没说哪里错。
 *   这正是 WEB-01「一条脏行整页白屏」当时缺的那句提示。
 */

import {
    parseEvent, parseEventResponse, parseStateUpdate, parseAgentControlArgs,
    parseTerrainRequest, parseTerrainResponse,
} from '../src/api/index.js';
import { listEventSchemas } from '../src/api/index.js';

/** 一份**合法**的 state-update 载荷（照 `library/full_state.js` 的生产形状造，不是拍脑袋）。 */
function validFullState(name = 'deepseek') {
    return {
        name,
        gameplay: {
            position: { x: 12.5, y: 64, z: -3.25 },
            dimension: 'overworld',
            gamemode: 'survival',
            health: 20,
            hunger: 18,
            biome: 'plains',
            weather: 'clear',
            timeOfDay: 6000,
            timeLabel: '正午',
        },
        action: { current: 'idle', kind: 'none', isIdle: true },
        surroundings: { below: 'grass_block', legs: 'air', head: 'air', firstBlockAboveHead: 'oak_log' },
        inventory: {
            counts: { oak_log: 12, dirt: 30 },
            stacksUsed: 2,
            totalSlots: 36,
            equipment: { helmet: null, chestplate: null, leggings: null, boots: null, mainHand: 'iron_pickaxe' },
        },
        nearby: { humanPlayers: ['steve'], botPlayers: [], entityTypes: ['cow'] },
        modes: { summary: 'idle' },
        facing: { name: 'north', text: '北' },
        lastFailure: null,
        sampledAt: 1763000000000,
        sampleStale: false,
    };
}

let pass = 0;
let fail = 0;

/**
 * 记录一条断言。
 * @param {string} title 人读标题
 * @param {boolean} ok
 * @param {string} detail 实际输出（拒绝时就是那句原因原文）
 */
function check(title, ok, detail) {
    if (ok) { pass += 1; console.log(`  PASS  ${title}`); }
    else { fail += 1; console.log(`  FAIL  ${title}`); }
    if (detail) console.log(`        ↳ ${detail}`);
}

const has = (reason, needle) => typeof reason === 'string' && reason.includes(needle);

console.log('═'.repeat(78));
console.log('契约层自检：三例校验 + 四个控制事件入参 + 地形请求/应答');
console.log(`契约登记表（${listEventSchemas().length} 条）：${listEventSchemas().join(', ')}`);
console.log('═'.repeat(78));

// ─────────────────────────────────────────────────────────────────────────────
// 一、state-update（出站载荷）三例
// ─────────────────────────────────────────────────────────────────────────────
console.log('\n【一】state-update 出站载荷');

{
    const r = parseStateUpdate({ deepseek: validFullState() });
    check('1.1 合法载荷通过', r.ok === true, r.ok ? `解析出 ${Object.keys(r.data).length} 只 bot` : r.reason);
}

{
    // 缺字段：拿掉 inventory.counts（WEB-01 白屏的直接触发点之一）
    const bad = validFullState('dirty');
    delete bad.inventory.counts;
    const r = parseStateUpdate({ deepseek: validFullState(), dirty: bad });
    // ★ 关键：坏条目被**逐条定位**（不是整包红掉），且原因指向具体字段
    check('1.2 缺字段被拒（且只点名坏条目的字段）',
        r.ok === false && has(r.reason, 'inventory.counts') && r.badKeys?.includes('dirty'),
        r.reason);
}

{
    // 类型错：health 传成字符串（"20" 是前端最容易造的脏值）
    const bad = validFullState('wrongtype');
    bad.gameplay.health = '20';
    const r = parseStateUpdate({ wrongtype: bad });
    check('1.3 类型错被拒（原因指出 gameplay.health）',
        r.ok === false && has(r.reason, 'gameplay.health'),
        r.reason);
}

{
    // 失败条目是**协议允许**的：`{error}` 不算脏数据（否则会把正常的失败态当 bug）
    const r = parseStateUpdate({ deepseek: { error: '首次取状态超时' } });
    check('1.4 {error} 条目是合法形状（失败态不该被当成脏行）', r.ok === true, r.ok ? '通过' : r.reason);
}

{
    // 非对象：整体形状错
    const r = parseStateUpdate(null);
    check('1.5 整包不是对象时被拒', r.ok === false, r.reason);
}

// ─────────────────────────────────────────────────────────────────────────────
// 二、四个控制事件入参（SEC-07 meta 在倒数第二，ack 不计入契约）
// ─────────────────────────────────────────────────────────────────────────────
console.log('\n【二】四个控制事件入参（start / stop / restart / destroy）');

for (const evt of ['start-agent', 'stop-agent', 'restart-agent', 'destroy-agent']) {
    const oldClient = parseEvent(evt, ['deepseek']);
    check(`2.x ${evt}：老客户端 ['bot'] 合法（无 meta 不算错）`,
        oldClient.ok === true, oldClient.ok ? '通过' : oldClient.reason);

    const withMeta = parseEvent(evt, ['deepseek', { requestId: 'rid-r13-0001' }]);
    check(`2.x ${evt}：SEC-07 ['bot', {requestId}] 合法`,
        withMeta.ok === true, withMeta.ok ? '通过' : withMeta.reason);
}

{
    const r = parseAgentControlArgs(['deepseek', { requestId: 42 }]);
    check('2.5 requestId 类型错被拒（指出 requestId）',
        r.ok === false && has(r.reason, 'requestId'), r.reason);
}

{
    const r = parseAgentControlArgs([]);
    check('2.6 空参数被拒（没有 agentName）', r.ok === false, r.reason);
}

{
    // 一个"看起来像 meta 但不是"的对象：requestId 为空串 ⇒ 按老客户端处理还是拒绝？
    // 契约的口径：`{requestId: ""}` **不是**合法 meta（`.min(1)`），必须报出来，
    // 否则幂等键变成空串，所有重试都命中同一条 ⇒ 第一次的失败被永久回放。
    const r = parseAgentControlArgs(['deepseek', { requestId: '' }]);
    check('2.7 空串 requestId 被拒（否则幂等键会退化成"永远命中"）',
        r.ok === false && has(r.reason, 'requestId'), r.reason);
}

// ─────────────────────────────────────────────────────────────────────────────
// 三、地形（请求 + 应答）
// ─────────────────────────────────────────────────────────────────────────────
console.log('\n【三】地形 request-terrain / get-terrain（请求 + 应答）');

{
    const r = parseTerrainRequest(undefined);
    check('3.1 只传 ack（opts 缺省）通过', r.ok === true, r.ok ? '按 {} 处理' : r.reason);
}

{
    const r = parseTerrainRequest({ mode: 'around', radius: 48, lod: 1 });
    check('3.2 合法请求通过', r.ok === true, r.ok ? '通过' : r.reason);
}

{
    const r = parseTerrainRequest({ mode: 'around', radius: 4 });
    check('3.3 radius 越界被拒（8..256）', r.ok === false && has(r.reason, 'radius'), r.reason);
}

{
    const r = parseTerrainRequest({ mode: 'everywhere' });
    check('3.4 mode 取值错被拒（指出 mode）', r.ok === false && has(r.reason, 'mode'), r.reason);
}

/** 一份合法的成功应答（字段名照 `agent/mindserver_proxy.js` 的 get-terrain 处理器）。 */
function validTerrainSuccess() {
    return {
        ok: true,
        mode: 'around',
        lod: 1,
        bbox: { x0: 0, x1: 15, z0: -16, z1: -1, y0: 40, y1: 90 },
        origin: [0, 40, -16],
        dtype: 'int16',
        count: 2,
        pos: 'AAAAAAABAAAAAgAAAAM=',   // base64：3 个 int16 × 2 个点
        types: 'AAA=',                  // base64：2 个字节
        fails: [{ x: 3, y: 64, z: -5, hits: 2 }],
        ms: 12,
    };
}

{
    const r = parseTerrainResponse(validTerrainSuccess());
    check('3.5 合法应答通过', r.ok === true, r.ok ? '通过' : r.reason);
}

{
    const r = parseTerrainResponse({ ok: false, reason: 'no_terrain_data' });
    check('3.6 失败应答通过（reason 可读是它的契约要求）', r.ok === true, r.ok ? '通过' : r.reason);
}

{
    // ok:true 但缺 pos/types/count ⇒ 前端解码器会静默画空图（WEB-09 那类）
    const bad = validTerrainSuccess();
    delete bad.pos;
    delete bad.types;
    const r = parseTerrainResponse(bad);
    check('3.7 成功应答缺 base64 字段被拒（指出 pos/types）',
        r.ok === false && has(r.reason, 'pos') && has(r.reason, 'types'), r.reason);
}

{
    const bad = validTerrainSuccess();
    bad.count = -1;
    const r = parseTerrainResponse(bad);
    check('3.8 count 为负被拒（指出 count）', r.ok === false && has(r.reason, 'count'), r.reason);
}

{
    // ok 是 undefined ⇒ 既不是成功也不是失败（"两种都不是"必须报出来）
    const r = parseTerrainResponse({ mode: 'around' });
    check('3.9 ok 缺失被拒（应答必须明确成功/失败）', r.ok === false, r.reason);
}

// ─────────────────────────────────────────────────────────────────────────────
// 四、注册表本身：接错线的编程错误必须**当场抛**（不是静默放过）
// ─────────────────────────────────────────────────────────────────────────────
console.log('\n【四】注册表纪律');

{
    let threw = null;
    try { parseEvent('no-such-event', {}); } catch (e) { threw = e; }
    check('4.1 给未登记事件校验 ⇒ 抛（加 handler 必须先登记契约）',
        threw instanceof Error && threw.message.includes('未在 src/api/index.js 登记'),
        threw?.message ?? '（没抛 —— 契约会变成摆设）');
}

{
    let threw = null;
    try { parseEventResponse('start-agent', { ok: true }); } catch (e) { threw = e; }
    check('4.2 对没有 response 契约的事件校验应答 ⇒ 抛',
        threw instanceof Error && threw.message.includes('没有声明 response 契约'),
        threw?.message ?? '（没抛 —— 说明调错函数了）');
}

{
    const r = parseEventResponse('request-terrain', validTerrainSuccess());
    check('4.3 request-terrain 的应答契约已登记且可校验', r.ok === true, r.ok ? '通过' : r.reason);
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n' + '═'.repeat(78));
console.log(`合计 ${pass} PASS / ${fail} FAIL`);
console.log('═'.repeat(78));
process.exit(fail === 0 ? 0 : 1);
