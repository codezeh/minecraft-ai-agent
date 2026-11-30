/**
 * W1.2：board handle runtime + mindserver 生命周期接线。
 *
 * 这里不打开真实 board 库、不读取 bots/：handle 用普通对象代替，
 * 只验证「唯一绑定 / 幂等 / 冲突 / 未就绪 / 解绑」这条运行时约束。
 * 末尾再做一组源码接线断言，防止 runtime 测试绿着、mindserver 却忘记绑定或解绑。
 */
import { readFileSync } from 'node:fs';
import { LayerError } from '../src/model/errors.js';
import {
    bindBoardHandle,
    getBoardHandle,
    isBoardHandleBound,
    unbindBoardHandle,
} from '../src/logic/board/runtime.js';
import { attachBoardServer } from '../src/agent/library/board_server.js';

let pass = 0;
let fail = 0;
const okCase = (name, evidence = '') => { pass++; console.log(`PASS ${name} ${evidence}`); };
const badCase = (name, actual) => { fail++; console.log(`FAIL ${name} ${JSON.stringify(actual)}`); };

/** 断言 getBoardHandle() 抛指定稳定错误码。 */
function expectNotReady(name) {
    try {
        getBoardHandle();
        badCase(name, { threw: false });
    } catch (e) {
        if (e instanceof LayerError && e.code === 'BOARD_HANDLE_NOT_READY') {
            okCase(name, `code=${e.code}`);
        } else {
            badCase(name, { name: e?.name, code: e?.code, message: e?.message });
        }
    }
}

/** 断言 bindBoardHandle() 抛指定稳定错误码。 */
function expectBindError(name, handle, code) {
    try {
        bindBoardHandle(handle);
        badCase(name, { threw: false });
    } catch (e) {
        if (e instanceof LayerError && e.code === code) {
            okCase(name, `code=${e.code}`);
        } else {
            badCase(name, { name: e?.name, code: e?.code, message: e?.message });
        }
    }
}

unbindBoardHandle();

const handleA = { db: { close() {} }, dir: 'memory-a', path: ':memory:' };
const handleB = { db: { close() {} }, dir: 'memory-b', path: ':memory:' };

// ① 未绑定：状态 false，读取抛稳定错误码。
if (isBoardHandleBound() === false) okCase('未绑定时 isBoardHandleBound() 为 false', 'false');
else badCase('未绑定时状态错误', { bound: isBoardHandleBound() });
expectNotReady('未绑定时 getBoardHandle() 抛 BOARD_HANDLE_NOT_READY');

// ② 绑定后：拿到同一对象。
bindBoardHandle(handleA);
let boundSame = false;
try { boundSame = getBoardHandle() === handleA; } catch { /* 下面统一判失败 */ }
if (isBoardHandleBound() === true && boundSame) {
    okCase('bindBoardHandle() 后可读取同一对象', 'identity=handleA');
} else {
    badCase('绑定后读取错误', { bound: isBoardHandleBound(), same: boundSame });
}

// ③ 同一对象重复绑定：幂等，不抛也不换对象。
let sameRepeated = false;
try {
    bindBoardHandle(handleA);
    sameRepeated = getBoardHandle() === handleA;
} catch { /* 下面统一判失败 */ }
if (sameRepeated) okCase('同一对象重复绑定幂等', 'identity=handleA');
else badCase('同一对象重复绑定不幂等', { same: sameRepeated });

// ④ 不同对象重复绑定：明确报错，原绑定不被覆盖。
expectBindError('不同对象重复绑定抛 BOARD_HANDLE_ALREADY_BOUND', handleB, 'BOARD_HANDLE_ALREADY_BOUND');
let conflictKeptOriginal = false;
try { conflictKeptOriginal = getBoardHandle() === handleA; } catch { /* 下面统一判失败 */ }
if (conflictKeptOriginal) okCase('冲突失败后原 handle 保持不变', 'identity=handleA');
else badCase('冲突失败后 handle 被覆盖', { same: conflictKeptOriginal });

// ⑤ 解绑后：回到未就绪状态；再次解绑是幂等的。
unbindBoardHandle();
if (isBoardHandleBound() === false) okCase('unbindBoardHandle() 后状态为 false', 'false');
else badCase('解绑后状态仍为 true', { bound: isBoardHandleBound() });
expectNotReady('解绑后 getBoardHandle() 回到 BOARD_HANDLE_NOT_READY');
unbindBoardHandle();
okCase('重复解绑幂等', 'ok');

// ⑥ 非法 handle：不让 null 变成「已绑定」。
expectBindError('bindBoardHandle(null) 抛 BOARD_HANDLE_INVALID', null, 'BOARD_HANDLE_INVALID');
if (isBoardHandleBound() === false) okCase('非法绑定后仍保持未绑定', 'false');
else badCase('非法绑定污染了状态', { bound: isBoardHandleBound() });

// ⑥-b attachBoardServer 不得把已绑定的 A 悄悄换成传入的 B。
{
    bindBoardHandle(handleA);
    let mismatch = null;
    try {
        attachBoardServer({ io: { on() {}, emit() {} }, db: handleB.db });
    } catch (e) {
        mismatch = e;
    }
    const kept = isBoardHandleBound() && getBoardHandle() === handleA;
    if (mismatch && /不一致/.test(String(mismatch.message)) && kept) {
        okCase('attachBoardServer 拒绝与已绑定 handle 不一致的 db，原 handle 不变', 'mismatch=blocked');
    } else {
        badCase('attachBoardServer 混用板库未被拦截', { message: mismatch?.message ?? null, kept });
    }
    unbindBoardHandle();
}

// ⑦ 源码接线：openBoard → bind → attach；所有正常收尾都走同一个 release 函数。
const source = readFileSync(new URL('../src/mindcraft/mindserver.js', import.meta.url), 'utf8');
const openAt = source.indexOf('const board = openBoard(prepareBoardDirForCurrentWorld());');
const bindAt = source.indexOf('bindBoardHandle(board);', openAt);
const attachAt = source.indexOf('boardServerHandle = attachBoardServer({', bindAt);
const releaseAt = source.indexOf('const releaseBoardHandle = () => {');
const unbindAt = source.indexOf('unbindBoardHandle();', releaseAt);
const closeAt = source.indexOf("server.once('close', releaseBoardHandle);", releaseAt);
const exitAt = source.indexOf("process.once('exit', releaseBoardHandle);", releaseAt);
const shutdownAt = source.indexOf('function shutdownOnce(', releaseAt);
const shutdownReleaseAt = source.indexOf('releaseBoardHandle();', shutdownAt);
const supervisorAt = source.indexOf('mindcraft.shutdownAndWait?.(', shutdownAt);
const wiringOk = openAt >= 0 && bindAt > openAt && attachAt > bindAt
    && releaseAt >= 0 && releaseAt < openAt && unbindAt > releaseAt
    && closeAt > releaseAt && exitAt > releaseAt
    && shutdownAt > releaseAt && shutdownReleaseAt > shutdownAt && supervisorAt > shutdownReleaseAt;
if (wiringOk) {
    okCase('mindserver 接线：openBoard→bind→attach，close/exit/shutdown 前解绑', 'source-order=ok');
} else {
    badCase('mindserver 生命周期接线顺序不对', {
        openAt, bindAt, attachAt, releaseAt, unbindAt, closeAt, exitAt,
        shutdownAt, shutdownReleaseAt, supervisorAt,
    });
}

unbindBoardHandle();

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
