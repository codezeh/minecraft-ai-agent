// 错误码注册测试（2026-10-29）
//
// 为什么需要这条测试：本项目已经踩过 4 次同一个坑 ——
//   NO_REACH / NOT_CLIMBABLE / UNSAFE / LIQUID_RISK
// 都是新模块用了新错误码但忘了注册，运行时 `fail()` 直接 throw：
//     throw new Error(`fail(): 非法 code "${code}"`);
// 表现是"功能莫名崩溃"，而报错信息完全不指向根因（只说 code 非法，不说是哪个模块忘了注册）。
//
// 这条测试把"用到的 code 必须在 CODES 里"变成硬约束。
import fs from 'node:fs';
import path from 'node:path';
import { CODES } from '../src/agent/library/contract.js';

let passed = 0, failed = 0;
function check(name, cond, detail = '') {
    if (cond) { passed++; console.log(`  PASS  ${name}  ${detail}`); }
    else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

// 1) CODES 本身要是合法数组
check('CODES 是非空数组', Array.isArray(CODES) && CODES.length > 0, `${CODES.length} 个`);
check('CODES 无重复', new Set(CODES).size === CODES.length, `${new Set(CODES).size}/${CODES.length}`);
check('CODES 全是大写加下划线', CODES.every(c => /^[A-Z][A-Z_]*$/.test(c)), '');

// 2) 扫源码里所有 fail('XXX')
//
// ★ T03 对齐（2026-11-05）：这里原来还扫 `code: 'XXX'`（宽口径），于是把任务板
//   **停止/结果码** DIED 也当成了"未注册错误码"而报红。报告 §S20 已判定那是**口径错**：
//   DIED 只出现在 `result: { code: 'DIED', at }` 这类数据载荷里，全仓 `fail('DIED'` = 0 次，
//   它属于任务板的另一套词汇表，不该进 CODES（进了反而会让 assertResult 误认它是 ActionResult 码）。
//   本文件的职责边界见文件头：「新模块用了新错误码但忘了注册，运行时 fail() 直接 throw」——
//   管的正是 fail() 的实参，所以只扫 fail()。同样的收窄也应用在 preflight §3（T02）。
const SRC = 'src';
// ★ r13 分层（2026-11-16）：本门禁只管**动作层**错误码（contract.CODES，消费者是 agent 执行链）。
//   协议层的码（BAD_REQUEST / INTERNAL_ERROR 等）是另一套词汇表：描述"这次请求为何不合法"，
//   消费者是面板前端，定义在 src/api/protocol_codes.js，**不进** contract.CODES。
//   若不按层区分，两种误判都会发生：
//     · 协议码被判"未注册"而假红（本文件引入分层时就这样红过一次）；
//     · 有人为过门禁把协议码塞进 CODES ⇒ 动作层多出永不会被产生的码，判据被污染。
//   所以这里显式跳过协议层目录。新增协议层目录时同步加进 PROTOCOL_LAYERS。
const PROTOCOL_LAYERS = new Set(['api', 'controller', 'service', 'dao', 'model']);
const files = [];
(function walk(d, topLevel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'bots' || e.name.startsWith('.')) continue;
        if (topLevel && PROTOCOL_LAYERS.has(e.name)) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p, false);
        else if (e.name.endsWith('.js')) files.push(p);
    }
})(SRC, true);

const used = new Map();   // code -> Set<file>
const PATTERNS = [
    /\bfail\(\s*'([A-Z_]+)'/g,        // fail('XXX') —— 唯一会在运行期直接 throw 的路径
];

/**
 * 去掉 JS 源码里的**注释**（行注释 + 块注释），**字符串/模板字符串原样保留**。
 *
 * ★ r12 / t25（这条是踩出来的）：本文件原来直接扫**原始文本**，于是
 *   `executor.js` 里一行**注释**「…`fail('BUDGET')` 会直接抛…」被当成真实调用，
 *   门禁报「未注册: BUDGET」——而那份代码其实一次都没传过这个字面量
 *   （真实路径是 `fail(planCode, …)`，planCode 已被折成 NO_PATH）。
 *   假红的代价不是"多看一行日志"：它会训练人"这条门禁可以忽略"，
 *   而这条门禁守的正是"未注册 code ⇒ 运行时 throw"这种真崩溃。
 *
 * 为什么必须真的做词法扫描、而不是几条正则：
 *   · 不能用"只认行首"偷懒 —— 真实调用大量出现在行中（`if (!mapDir) return fail('INTERNAL', …)`），
 *     那样会漏掉真问题（比假红更糟）；
 *   · 不能简单 `split('//')` —— 字符串里的 `//`（URL、正则）会被当成注释，把后面的代码吃掉
 *     ⇒ 同样漏真问题；
 *   · 所以按字符走状态机：code / line / block / 单引号 / 双引号 / 模板串。
 *     模板串里的 `${…}` 原样保留（宁可少剥，不可漏扫）。
 */
function stripComments(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    let state = 'code';        // code | line | block | sq | dq | tpl
    while (i < n) {
        const c = src[i], c2 = src[i + 1];
        if (state === 'code') {
            if (c === '/' && c2 === '/') { state = 'line'; i += 2; continue; }
            if (c === '/' && c2 === '*') { state = 'block'; i += 2; continue; }
            if (c === "'") { state = 'sq'; out += c; i += 1; continue; }
            if (c === '"') { state = 'dq'; out += c; i += 1; continue; }
            if (c === '`') { state = 'tpl'; out += c; i += 1; continue; }
            out += c; i += 1; continue;
        }
        if (state === 'line') {
            if (c === '\n') { state = 'code'; out += c; }   // 保留换行，行号仍可对得上
            i += 1; continue;
        }
        if (state === 'block') {
            if (c === '*' && c2 === '/') { state = 'code'; i += 2; } else i += 1;
            continue;
        }
        // 字符串/模板串内部：原样保留（含转义），只关心它的结束引号
        out += c;
        if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
        if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) {
            state = 'code';
        }
        i += 1;
    }
    return out;
}

// 剥注释器自身的守卫：注释里的 fail('X') 必须消失，字符串里的必须留下。
// （没有这条，"剥注释"本身坏了也不会有人发现 —— 它坏了就是"假红"复发或"真问题被吞"。）
{
    const probe = "// fail('COMMENTED_CODE')\n"
        + "const a = 'ok';  /* fail('BLOCK_CODE') */\n"
        + "const u = 'http://x/y';  fail('REAL_CODE');\n"
        + "const t = `fail('TPL_CODE')`;\n";
    const stripped = stripComments(probe);
    const noCommented = !stripped.includes('COMMENTED_CODE') && !stripped.includes('BLOCK_CODE');
    const keepsString = stripped.includes('http://x/y') && stripped.includes('REAL_CODE');
    check('剥注释器：注释里的 fail() 不算，字符串里的留给扫描', noCommented && keepsString,
        noCommented && keepsString ? '（含 TPL_CODE 保留：宁可少剥不可漏扫）' : JSON.stringify(stripped.slice(0, 120)));
}

for (const f of files) {
    const s = stripComments(fs.readFileSync(f, 'utf8'));
    for (const re of PATTERNS) {
        for (const mm of s.matchAll(re)) {
            if (!used.has(mm[1])) used.set(mm[1], new Set());
            used.get(mm[1]).add(path.relative('.', f));
        }
    }
}

const missing = [...used.keys()].filter(k => !CODES.includes(k)).sort();
console.log(`\n  扫到 ${used.size} 个错误码，CODES 注册 ${CODES.length} 个`);
if (missing.length) {
    for (const k of missing) {
        console.log(`    未注册: ${k}`);
        for (const f of used.get(k)) console.log(`        ${f}`);
    }
}
check('所有用到的错误码都已注册在 CODES 里', missing.length === 0,
    missing.length ? missing.join(', ') : '');

// 3) 关键：fail() 对未注册 code 会 throw，必须验证这个行为本身是"响亮的"
//    （如果哪天有人把 throw 改成静默返回，这条测试会失败，提醒他别这么做）
{
    const { fail } = await import('../src/agent/library/contract.js');
    let threw = false;
    try { fail('__DEFINITELY_NOT_A_REAL_CODE__'); } catch { threw = true; }
    check('fail() 对未注册 code 会 throw（不静默）', threw, '');
}

console.log(`\n合计 ${passed} PASS / ${failed} FAIL`);
process.exit(failed ? 1 : 0);
