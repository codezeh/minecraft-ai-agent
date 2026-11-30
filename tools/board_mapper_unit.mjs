/**
 * W1.1 mapper 回归：纯行映射必须与旧 board_store.rowToJob 的口径逐字段一致。
 *
 * 运行：node tools/board_mapper_unit.mjs
 */
import assert from 'node:assert/strict';
import { mapBoardRow } from '../src/logic/board/mapper.js';
import { rowToJob } from '../src/agent/library/board_store.js';

let pass = 0;
let fail = 0;

function runCase(name, fn) {
    try {
        fn();
        pass++;
        console.log(`PASS ${name}`);
    } catch (e) {
        fail++;
        console.log(`FAIL ${name}: ${e?.message ?? e}`);
    }
}

const fullRow = {
    id: 'j_1',
    kind: 'personal',
    parentId: null,
    title: 'mine',
    skill: 'mine',
    args: '{"block":"oak_log"}',
    why: null,
    priority: 5,
    source: 'test',
    assignee: 'alice',
    requires: '{"items":{"oak_log":1}}',
    claims: '[]',
    state: 'ready',
    attempts: 2,
    maxAttempts: 3,
    lease_owner: 'alice',
    lease_until: 123456,
    progress: '{"count":1,"want":3}',
    checkpoint: '{"step":"chop"}',
    result: '{"ok":true}',
    interrupted: '{"code":"INTERRUPTED"}',
    notBefore: 100,
    repeat_ms: 60000,
    dependsOn: '["j_0"]',
    createdAt: 1,
    updatedAt: 2,
};

const fullExpected = {
    id: 'j_1',
    kind: 'personal',
    parentId: null,
    title: 'mine',
    skill: 'mine',
    args: { block: 'oak_log' },
    why: null,
    priority: 5,
    source: 'test',
    assignee: 'alice',
    requires: { items: { oak_log: 1 } },
    claims: [],
    state: 'ready',
    attempts: 2,
    maxAttempts: 3,
    progress: { count: 1, want: 3 },
    checkpoint: { step: 'chop' },
    result: { ok: true },
    interrupted: { code: 'INTERRUPTED' },
    notBefore: 100,
    dependsOn: ['j_0'],
    createdAt: 1,
    updatedAt: 2,
    repeat: { everyMs: 60000 },
    lease: { owner: 'alice', until: 123456 },
};

runCase('完整行：mapBoardRow 逐字段等于既有 rowToJob', () => {
    const mapped = mapBoardRow(fullRow);
    const legacy = rowToJob(fullRow);
    assert.deepStrictEqual(mapped, legacy);
    assert.deepStrictEqual(mapped, fullExpected);
    assert.deepStrictEqual(Object.keys(mapped).sort(), Object.keys(legacy).sort());
});

runCase('坏 JSON：所有 JSON 列仍返回 null', () => {
    const bad = { ...fullRow };
    for (const key of ['args', 'requires', 'claims', 'progress', 'checkpoint', 'result', 'dependsOn', 'interrupted']) {
        bad[key] = '{not-json';
    }
    const mapped = mapBoardRow(bad);
    const legacy = rowToJob(bad);
    for (const key of ['args', 'requires', 'claims', 'progress', 'checkpoint', 'result', 'dependsOn', 'interrupted']) {
        assert.equal(mapped[key], null, key);
    }
    assert.deepStrictEqual(mapped, legacy);
});

runCase('lease/repeat 合并：有值时形状与旧实现一致', () => {
    const mapped = mapBoardRow(fullRow);
    assert.deepStrictEqual(mapped.lease, { owner: 'alice', until: 123456 });
    assert.deepStrictEqual(mapped.repeat, { everyMs: 60000 });
    assert.equal(Object.hasOwn(mapped, 'lease_owner'), false);
    assert.equal(Object.hasOwn(mapped, 'lease_until'), false);
    assert.equal(Object.hasOwn(mapped, 'repeat_ms'), false);
    assert.deepStrictEqual(mapped, rowToJob(fullRow));
});

runCase('lease/repeat 缺省：lease 仍补默认对象，repeat 为 null', () => {
    const row = { ...fullRow, lease_owner: null, lease_until: null, repeat_ms: null };
    const mapped = mapBoardRow(row);
    assert.deepStrictEqual(mapped.lease, { owner: null, until: null });
    assert.equal(mapped.repeat, null);
    assert.deepStrictEqual(mapped, rowToJob(row));
});

runCase('空行：旧、新映射都返回 null', () => {
    assert.equal(mapBoardRow(null), null);
    assert.equal(rowToJob(null), null);
});

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
