/**
 * P3 service 双形态（选择器 + remote 骨架）离线单测。
 *
 * 锁六件事（对应 docs/arch/tasks/p3-dual-form.md 的验收 1/3/4 与硬约束）：
 *   ① 形态判据只有一份真相（`service/deployment.js` 委托 `api/connection.js` 的 zod 枚举）；
 *   ② 选择器按配置选实现：local ⇒ `board/local`，remote ⇒ `board/remote`（登记快照可断言）；
 *   ③ **配置缺失/非法一律回落 local，绝不抛**，但日志分两档（F3 收口）：
 *      「没写」（无文件 / 空对象 / 无 deployment 段）⇒ **静默**（默认值不是异常）；
 *      「写错」（mode:"xxx" / mode 为空串 / 坏 JSON）⇒ **恰好一行**警告；
 *   ④ 启动日志打印「当前形态：local/remote」，且形态**决定一次**（重复调用不重装配、不换形态）；
 *   ⑤ remote 调用即抛 `NotImplementedError`，消息含**缺失协议清单**；**不许**静默返回空对象；
 *   ⑥ local 路径可用：board 读路径走已绑定的临时 handle；connection 自描述可用。
 *
 * 不连网络、不起面板、不读仓库真实 config/network.json（全部用临时夹具）。
 *
 * 输出格式：PASS <用例> <证据> / FAIL <用例> <实际>，全过退出码 0。
 * ★ 文件名以 `_unit.mjs` 结尾 ⇒ 被 `tools/unit_all.mjs` **自动纳入**（无需登记）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

import {
    assemble,
    assembleAtStartup,
    currentDeployment,
    formatDeploymentLine,
    resolveDeploymentMode,
    loadNetworkConfig,
    __resetAssemblyForTests,
    ENV_DEPLOY_MODE,
} from '../src/logic/assemble.js';
import { board } from '../src/service/board.js';
import { terrain } from '../src/service/terrain.js';
import { connection } from '../src/service/connection.js';
import { DEPLOYMENT_MODES, DEPLOYMENT_MODE_VALUES, isDeploymentMode } from '../src/service/deployment.js';
import { MISSING_PROTOCOL } from '../src/logic/board/remote.js';
import { openBoard } from '../src/agent/library/board_store.js';
import { bindBoardHandle, unbindBoardHandle } from '../src/logic/board/runtime.js';

let pass = 0, fails = 0;
const okCase = (name, evidence = '') => { pass++; console.log(`PASS ${name} ${evidence}`); };
const badCase = (name, actual) => { fails++; console.log(`FAIL ${name} ${JSON.stringify(actual)}`); };

// 临时夹具目录（每进程独立，避免两路并发测试互删，见 T15 的做法）
const DIR = mkdtempSync(join(os.tmpdir(), 'deploy-mode-unit-'));

/** 写一个 network.json 夹具，返回 file URL。 */
function fixture(name, content) {
    const p = join(DIR, name);
    mkdirSync(DIR, { recursive: true });
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
    return pathToFileURL(p);
}

/** 一个"不存在的文件"的 URL（用来测「无文件」）。 */
const MISSING = pathToFileURL(join(DIR, 'does-not-exist', 'network.json'));

/** 捕获日志的假 logger（装配/启动日志断言用）。 */
function makeLogger() {
    const logLines = [], warnLines = [];
    return {
        logLines,
        warnLines,
        log: (...a) => logLines.push(a.join(' ')),
        warn: (...a) => warnLines.push(a.join(' ')),
    };
}

/** 每次独立用例前重置装配（含 assembleAtStartup 的记忆化结论）。 */
const reset = () => __resetAssemblyForTests();

/** 取登记快照里某个域的实现名。 */
const implOf = (registry, domain) => (registry.find((r) => r.name === domain) || {}).impl;

/** 所有域的 impl 前缀（local/remote 一眼可辨）。 */
const implsOf = (registry) => registry.map((r) => r.impl).join(', ');

/* ══════════════════════════════════════════════════════════════
 * ① 判据单一真源
 * ══════════════════════════════════════════════════════════════ */
{
    const yes = ['local', 'remote'].every((v) => isDeploymentMode(v) === true);
    const no = ['lan', 'LOCAL', '', null, undefined, 0, {}, []].every((v) => isDeploymentMode(v) === false);
    const modes = DEPLOYMENT_MODE_VALUES.join(',');
    if (yes && no && modes === 'local,remote') {
        okCase('① 形态判据：只认 local/remote（大小写、空串、非字符串全否）', `合法值=${modes}`);
    } else {
        badCase('① 形态判据', { yes, no, modes });
    }
}

/* ══════════════════════════════════════════════════════════════
 * ② 配置缺失/非法 ⇒ 一律回落 local，但「**没写**」与「**写错**」的日志待遇不同（F3 收口）
 *    · 没写（无文件 / 空对象 / 有内容但无 deployment 段）⇒ **静默**：默认值不是异常
 *    · 写错（mode:"xxx" / mode 为空串 / 坏 JSON）        ⇒ **恰好一行**警告
 *   F3 前这里一律要求"1 行警告"，把「本仓 config/network.json 没有 deployment 段」
 *   这种正常默认也报成故障，警告随即贬值 —— 所以本条按语义拆成两组。
 * ══════════════════════════════════════════════════════════════ */
{
    // ── 2a. 「没写」⇒ 静默（0 行警告），但不是"悄悄降级"：source/reason 仍可查 ──
    const silentCases = [
        ['无文件', MISSING],
        ['空对象', fixture('empty.json', {})],
    ];
    for (const [label, url] of silentCases) {
        reset();
        let res = null, err = null;
        try {
            res = assemble({ networkConfigUrl: url, env: {} });
        } catch (e) {
            err = e;
        }
        const modeLocal = res && res.mode === DEPLOYMENT_MODES.LOCAL;
        const noWarn = res && res.warnings.length === 0;
        const sourceDefault = res && res.source === 'default';
        const reasonReadable = res && typeof res.reason === 'string' && res.reason.length > 0;
        const allLocal = res && res.registry.every((r) => String(r.impl).endsWith('/local'));
        if (!err && modeLocal && noWarn && sourceDefault && reasonReadable && allLocal) {
            okCase(`② ${label} ⇒ 静默回落 local（0 行警告：默认值不是异常）`,
                `source=${res.source} reason="${String(res.reason).slice(0, 30)}…" impl=${implsOf(res.registry)}`);
        } else {
            badCase(`② ${label} 应静默`, {
                err: err && err.message, mode: res && res.mode, source: res && res.source,
                warnings: res && res.warnings, reason: res && res.reason,
            });
        }
    }

    // ── 2b. ★ F3 的头号用例：**本仓真实配置的形状**（有 servers/bind，没有 deployment 段）。
    //    用户看到的就是启动那几行，所以这里断言**启动输出里 warnLines 为 0**、
    //    且仍打印恰好一行「当前形态：local（来源：default）」—— 静默不等于看不见。
    reset();
    const lg = makeLogger();
    const realShape = fixture('real-shape.json', {
        servers: { main: { bind: 'localhost' } },
        whiteList: true,
        onlineMode: true,
    });
    const rReal = assembleAtStartup({ networkConfigUrl: realShape, env: {}, logger: lg });
    const zeroWarnLine = lg.warnLines.length === 0 && rReal && rReal.warnings.length === 0;
    const oneShapeLine = lg.logLines.length === 1
        && lg.logLines[0].includes('当前形态：local') && lg.logLines[0].includes('来源：default');
    if (zeroWarnLine && oneShapeLine) {
        okCase('② 有 servers 但无 deployment 段 ⇒ 启动 0 行警告（只留 1 行形态）',
            `log="${lg.logLines[0]}"`);
    } else {
        badCase('② 无 deployment 段的启动输出', { warnLines: lg.warnLines, logLines: lg.logLines, w: rReal && rReal.warnings });
    }

    // ── 2c. 「写错」⇒ 恰好一行警告（真的配错了才值得占用注意力）──
    const warnCases = [
        ['mode:"xxx"', fixture('bad-mode.json', { deployment: { mode: 'xxx' } }), 'xxx'],
        ['坏 JSON', fixture('broken.json', '{ "deployment": '), null],
        ['deployment.mode 为空串', fixture('blank-mode.json', { deployment: { mode: '' } }), null],
    ];

    for (const [label, url, mustMention] of warnCases) {
        reset();
        let res = null, err = null;
        try {
            res = assemble({ networkConfigUrl: url, env: {} });
        } catch (e) {
            err = e;
        }
        const modeLocal = res && res.mode === DEPLOYMENT_MODES.LOCAL;
        const oneWarn = res && res.warnings.length === 1;
        const singleLine = res && res.warnings.every((w) => !w.includes('\n'));
        const mentions = mustMention ? res.warnings[0].includes(mustMention) : true;
        const allLocal = res && res.registry.every((r) => String(r.impl).endsWith('/local'));
        if (!err && modeLocal && oneWarn && singleLine && mentions && allLocal) {
            okCase(`② ${label} ⇒ 回落 local + 1 行警告`, `warn="${res.warnings[0].slice(0, 46)}…" impl=${implsOf(res.registry)}`);
        } else {
            badCase(`② ${label} 回落`, { err: err && err.message, mode: res && res.mode, warnings: res && res.warnings });
        }
    }
}

/* ══════════════════════════════════════════════════════════════
 * ③ 两种合法取值 ⇒ 注册对应实现（验收 1）
 * ══════════════════════════════════════════════════════════════ */
{
    reset();
    const localCfg = fixture('local.json', { deployment: { mode: 'local' }, servers: { main: { bind: 'localhost' } } });
    const localRes = assemble({ networkConfigUrl: localCfg, env: {} });

    reset();
    const remoteCfg = fixture('remote.json', { deployment: { mode: 'remote' }, servers: { main: { bind: 'all' } } });
    const remoteRes = assemble({ networkConfigUrl: remoteCfg, env: {} });

    const localOk = localRes.mode === 'local' && localRes.source === 'config'
        && implOf(localRes.registry, 'board') === 'board/local'
        && implOf(localRes.registry, 'terrain') === 'terrain/local'
        && implOf(localRes.registry, 'connection') === 'connection/local'
        && localRes.warnings.length === 0;
    const remoteOk = remoteRes.mode === 'remote' && remoteRes.source === 'config'
        && implOf(remoteRes.registry, 'board') === 'board/remote'
        && implOf(remoteRes.registry, 'terrain') === 'terrain/remote'
        && implOf(remoteRes.registry, 'connection') === 'connection/remote'
        && remoteRes.warnings.length === 0;

    if (localOk && remoteOk) {
        okCase('③ mode=local ⇒ 全 local 实现；mode=remote ⇒ 全 remote 实现（source=config）',
            `local=[${implsOf(localRes.registry)}] remote=[${implsOf(remoteRes.registry)}]`);
    } else {
        badCase('③ 按配置选实现', {
            local: { mode: localRes.mode, impls: implsOf(localRes.registry), w: localRes.warnings },
            remote: { mode: remoteRes.mode, impls: implsOf(remoteRes.registry), w: remoteRes.warnings },
        });
    }
}

/* ══════════════════════════════════════════════════════════════
 * ④ 启动日志 + 形态决定一次（验收 1 的"启动日志打印形态"、硬约束"运行中不变"）
 * ══════════════════════════════════════════════════════════════ */
{
    // 4a. local 启动：日志行含「当前形态：local」
    reset();
    const lg1 = makeLogger();
    const r1 = assembleAtStartup({ networkConfigUrl: fixture('start-local.json', { deployment: { mode: 'local' } }), env: {}, logger: lg1 });
    const lineLocal = lg1.logLines[0] || '';
    const okLocalLine = r1 && r1.mode === 'local'
        && lineLocal.includes('当前形态：local') && lineLocal.includes('来源：config') && lineLocal.includes('board/local');

    // 4b. remote 启动：日志行含「当前形态：remote」，且缺失协议清单可枚举
    reset();
    const lg2 = makeLogger();
    const r2 = assembleAtStartup({ networkConfigUrl: fixture('start-remote.json', { deployment: { mode: 'remote' } }), env: {}, logger: lg2 });
    const lineRemote = lg2.logLines[0] || '';
    const okRemoteLine = r2 && r2.mode === 'remote'
        && lineRemote.includes('当前形态：remote') && lineRemote.includes('board/remote');

    if (okLocalLine && okRemoteLine) {
        okCase('④ 启动日志打印「当前形态：local/remote」+ 来源 + 实现',
            `local="${lineLocal}" | remote="${lineRemote}"`);
    } else {
        badCase('④ 启动日志', { lineLocal, lineRemote, r1: r1 && r1.mode, r2: r2 && r2.mode });
    }

    // 4c. 形态决定一次：已装配后再以另一形态调用 ⇒ 返回同一结论、不重装配、不再打印
    const lg3 = makeLogger();
    const r3 = assembleAtStartup({ networkConfigUrl: fixture('start-remote2.json', { deployment: { mode: 'local' } }), env: {}, logger: lg3 });
    const stillRemote = r3 && r3.mode === 'remote';
    const noNewLog = lg3.logLines.length === 0 && lg3.warnLines.length === 0;
    const sameObject = r3 === r2;
    if (stillRemote && noNewLog && sameObject) {
        okCase('④ 形态运行中不变：再次启动装配返回同一结论、不重读配置、不重复注册', `mode=${r3.mode}`);
    } else {
        badCase('④ 形态运行中不变', { mode: r3 && r3.mode, noNewLog, sameObject });
    }

    // 4d. currentDeployment 与 formatDeploymentLine 是同一份结论
    const cur = currentDeployment();
    const fmt = cur ? formatDeploymentLine(cur) : '';
    if (cur && cur.mode === 'remote' && fmt.includes('当前形态：remote')) {
        okCase('④ currentDeployment()/formatDeploymentLine() 与装配结论一致', fmt.slice(0, 40) + '…');
    } else {
        badCase('④ 诊断结论一致', { cur: cur && cur.mode, fmt });
    }
}

/* ══════════════════════════════════════════════════════════════
 * ⑤ remote 调用即抛 + 缺失协议清单 + 不许静默返回空对象（验收 3）
 * ══════════════════════════════════════════════════════════════ */
{
    reset();
    assemble({ networkConfigUrl: fixture('remote-call.json', { deployment: { mode: 'remote' } }), env: {} });

    // 5a. listJobs：抛 NotImplementedError，消息含清单里每一条"需要什么"
    let err1 = null;
    let ret1;
    try {
        ret1 = board.listJobs({ state: 'pending' });
    } catch (e) {
        err1 = e;
    }
    const isNI = err1 && err1.name === 'NotImplementedError' && err1.code === 'NOT_IMPLEMENTED';
    const needAll = MISSING_PROTOCOL.every((p) => err1.message.includes(p.need));
    const mentionsCount = err1.message.includes('1.') && err1.message.includes(`${MISSING_PROTOCOL.length}.`);
    const notSilent = ret1 === undefined;   // 抛了 ⇒ 不可能"正常返回一个空对象"

    if (isNI && needAll && mentionsCount && notSilent) {
        okCase('⑤ remote.listJobs ⇒ NotImplementedError，消息含全部缺失协议（不许静默返回空对象）',
            `${err1.code} 条目=${MISSING_PROTOCOL.length} 首行="${err1.message.split('\n')[0].slice(0, 34)}…"`);
    } else {
        badCase('⑤ remote.listJobs 未实现语义', { isNI, needAll, mentionsCount, notSilent, ret: ret1 });
    }

    // 5b. countJobs 同样抛（不能只拦一个方法），且同样带全清单
    let err2 = null;
    try { board.countJobs(); } catch (e) { err2 = e; }
    const bothThrow = err2 && err2.code === 'NOT_IMPLEMENTED'
        && err2.message.includes('[counts]')
        && MISSING_PROTOCOL.every((p) => err2.message.includes(`[${p.id}]`));
    // 5c. 清单本身可枚举（诊断面板/文档共用一份）
    const listed = MISSING_PROTOCOL.length >= 6
        && ['list', 'get', 'counts', 'subscribe', 'lease-clock', 'auth', 'offline'].every((id) => MISSING_PROTOCOL.some((p) => p.id === id));
    if (bothThrow && listed) {
        okCase('⑤ remote.countJobs 同抛；缺失协议清单可枚举（id 稳定，供诊断引用）', `条目：${MISSING_PROTOCOL.map((p) => p.id).join('/')}`);
    } else {
        badCase('⑤ remote.countJobs / 清单', { err2: err2 && err2.code, listed });
    }
}

/* ══════════════════════════════════════════════════════════════
 * ⑥ local 路径零变化（硬约束）
 * ══════════════════════════════════════════════════════════════ */
{
    reset();
    assemble({ networkConfigUrl: fixture('local-behavior.json', { deployment: { mode: 'local' } }), env: {} });

    // 6a. board local 已进入读路径实现：绑定临时 handle 后应返回空列表/空计数。
    const boardDir = join(DIR, 'board-local');
    mkdirSync(boardDir, { recursive: true });
    const boardHandle = openBoard(boardDir);
    bindBoardHandle(boardHandle);
    let listOut = null;
    let countsOut = null;
    let boardErr = null;
    try {
        listOut = board.listJobs({ scope: 'all' });
        countsOut = board.countJobs();
    } catch (e) {
        boardErr = e;
    } finally {
        unbindBoardHandle();
        try { boardHandle.db.close?.(); } catch { /* ignore */ }
    }
    const boardWorks = !boardErr
        && Array.isArray(listOut?.jobs) && listOut.jobs.length === 0 && listOut.scope === 'all'
        && countsOut && countsOut.pending === 0 && countsOut.done === 0
        && implOf(describeRegistrySnapshot(), 'board') === 'board/local';

    // 6b. connection local 的 describeDeployment 本来就是已实现的：本地形态必须仍能自描述
    const info = connection.describeDeployment();
    const connWorks = info && info.mode === 'local' && info.impl === 'connection/local'
        && Array.isArray(info.warnings) && typeof info.reason === 'string';

    if (boardWorks && connWorks) {
        okCase('⑥ local 行为可用：board 读路径返回空板、connection 自描述仍可用',
            `board=${listOut.scope}/${listOut.jobs.length} deployment=${info.mode}/${info.impl}`);
    } else {
        badCase('⑥ local 行为', { boardErr: boardErr && boardErr.message, listOut, countsOut, info });
    }
}

/** 取当前登记快照（不经 assemble 返回值，验证门面真的注册了）。 */
function describeRegistrySnapshot() {
    return [
        { name: 'board', impl: board.__implName() },
        { name: 'terrain', impl: terrain.__implName() },
        { name: 'connection', impl: connection.__implName() },
    ];
}

/* ══════════════════════════════════════════════════════════════
 * ⑦ 优先级与非法显式入参（env 覆盖 config；显式非法 ⇒ 抛，配置非法 ⇒ 不抛）
 * ══════════════════════════════════════════════════════════════ */
{
    // 7a. env 覆盖 config
    const cfgLocal = fixture('prio.json', { deployment: { mode: 'local' } });
    const byEnv = resolveDeploymentMode({ env: { [ENV_DEPLOY_MODE]: 'remote' }, networkConfig: loadNetworkConfig(cfgLocal).config });
    const envWins = byEnv.mode === 'remote' && byEnv.source === 'env';

    // 7b. env 非法 ⇒ 回落 local + 一行警告（不抛）
    const badEnv = resolveDeploymentMode({ env: { [ENV_DEPLOY_MODE]: 'LAN' }, networkConfig: null });
    const envFallback = badEnv.mode === 'local' && badEnv.warnings.length === 1 && badEnv.warnings[0].includes('LAN');

    // 7c. 显式非法 ⇒ 抛（代码错误，不回落）
    let explicitThrew = false;
    try { resolveDeploymentMode({ env: {}, mode: 'xxx' }); } catch { explicitThrew = true; }

    // 7d. 显式非法走启动装配 ⇒ **不抛**，仅告警（启动路径可用性优先）
    reset();
    const lg = makeLogger();
    let startupThrew = false, startupRes;
    try {
        startupRes = assembleAtStartup({ mode: 'xxx', env: {}, networkConfig: null, logger: lg });
    } catch { startupThrew = true; }
    const startupSafe = !startupThrew && startupRes === null && lg.warnLines.length === 1
        && lg.warnLines[0].includes('装配失败');

    if (envWins && envFallback && explicitThrew && startupSafe) {
        okCase('⑦ env 覆盖 config；env 非法回落 local+警告；显式非法 ⇒ 抛（但启动装配不抛，只告警）',
            `envWins=${byEnv.mode}/${byEnv.source} explicitThrew=${explicitThrew} startupSafe=${startupSafe}`);
    } else {
        badCase('⑦ 优先级/非法处理', { envWins, envFallback, explicitThrew, startupSafe, warn: lg.warnLines });
    }
}

/* ══════════════════════════════════════════════════════════════
 * ⑧ 矛盾提示：mode=remote 但 bind=localhost ⇒ 只告警不覆盖（既有语义不变）
 * ══════════════════════════════════════════════════════════════ */
{
    const res = resolveDeploymentMode({
        env: {},
        networkConfig: { deployment: { mode: 'remote' }, servers: { main: { bind: 'localhost' } } },
    });
    const warned = res.mode === 'remote' && res.warnings.length === 1 && res.warnings[0].includes('bind=localhost');
    if (warned) okCase('⑧ remote + bind=localhost ⇒ 矛盾只告警，不覆盖 mode', 'mode=remote');
    else badCase('⑧ 矛盾告警', res);
}

/* ══════════════════════════════════════════════════════════════
 * ⑨ 装配期注入的 deps 是冻结的（防运行中改形态）
 * ══════════════════════════════════════════════════════════════ */
{
    reset();
    let seen = null;
    assemble({
        networkConfigUrl: fixture('frozen.json', { deployment: { mode: 'local' } }),
        env: {},
        services: [{ domain: 'probe', facade: connection, factory: (deps) => { seen = deps; return { describeDeployment: () => ({}), connect: () => {}, disconnect: () => {} }; } }],
    });
    const frozen = seen && Object.isFrozen(seen) && seen.mode === 'local';
    reset();
    if (frozen) okCase('⑨ 装配注入的 deps 冻结（运行中不许改形态）', `mode=${seen.mode} frozen=${Object.isFrozen(seen)}`);
    else badCase('⑨ deps 冻结', seen);
}

/* ══════════════════════════════════════════════════════════════
 * ⑩ 接线：真实启动路径（mindcraft.js 的 init）**真的**调了启动装配，且在起控制面之前
 *     —— 这里的断言只读源码文本、不 import mindcraft.js（否则会拉起 mineflayer/http）。
 *     没有这一条，"启动日志打印形态"就只证明了 assembleAtStartup 自己会打印，
 *     而没有证明它被调过（本仓历史上最典型的缺陷就是"函数写对了但没接线"）。
 * ══════════════════════════════════════════════════════════════ */
{
    const src = readFileSync(new URL('../src/mindcraft/mindcraft.js', import.meta.url), 'utf8');
    const initAt = src.indexOf('export function init(');
    const assembleAt = src.indexOf('assembleAtStartup()', initAt);
    const createAt = src.indexOf('createMindServer(', initAt);
    const imported = /import\s*\{\s*assembleAtStartup\s*\}\s*from\s*'\.\.\/logic\/assemble\.js'/.test(src);
    const wired = initAt !== -1 && assembleAt !== -1 && createAt !== -1 && assembleAt < createAt;
    if (imported && wired) {
        okCase('⑩ 接线：init() 在建控制面**之前**调 assembleAtStartup()（启动日志因此必然打印）',
            `init@${initAt} assemble@${assembleAt} createMindServer@${createAt}`);
    } else {
        badCase('⑩ 启动装配接线', { imported, wired, initAt, assembleAt, createAt });
    }
}

/* ══════════════════════════════════════════════════════════════ */
console.log('============================================');
console.log(`${pass}/${pass + fails} 个用例通过`);
console.log('============================================');
try { rmSync(DIR, { recursive: true, force: true }); } catch { /* 清理失败不许让测试变红 */ }
process.exit(fails === 0 ? 0 : 1);
