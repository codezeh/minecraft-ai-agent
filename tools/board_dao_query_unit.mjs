/**
 * W1.1/W1.3 DAO 查询回归：过滤组合、参数化、limit 边界、state 分组计数。
 *
 * 运行：node tools/board_dao_query_unit.mjs
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
    execSchema,
    queryJobRows,
    findJobs,
    countJobsByState,
} from '../src/dao/board.js';

let pass = 0;
let fail = 0;
const opened = [];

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

const BASE_ROWS = [
    { id: 'ready-shared-mine', state: 'ready', assignee: null, skill: 'mine', priority: 9, createdAt: 1 },
    { id: 'ready-alice-mine', state: 'ready', assignee: 'alice', skill: 'mine', priority: 8, createdAt: 2 },
    { id: 'claimed-alice-build', state: 'claimed', assignee: 'alice', skill: 'build', priority: 7, createdAt: 3 },
    { id: 'done-shared-mine', state: 'done', assignee: null, skill: 'mine', priority: 6, createdAt: 4 },
    { id: 'failed-unassigned-none', state: 'failed', assignee: null, skill: null, priority: 5, createdAt: 5 },
    { id: 'cancelled-bob-build', state: 'cancelled', assignee: 'bob', skill: 'build', priority: 4, createdAt: 6 },
    { id: 'paused-alice-mine', state: 'paused', assignee: 'alice', skill: 'mine', priority: 3, createdAt: 7 },
    { id: 'blocked-shared-build', state: 'blocked', assignee: null, skill: 'build', priority: 2, createdAt: 8 },
    { id: 'running-carol-mine', state: 'running', assignee: 'carol', skill: 'mine', priority: 1, createdAt: 9 },
    { id: 'pending-bob-mine', state: 'pending', assignee: 'bob', skill: 'mine', priority: 10, createdAt: 10 },
];

function makeDb(rows = BASE_ROWS) {
    const db = new DatabaseSync(':memory:');
    opened.push(db);
    execSchema(db);
    const insert = db.prepare(`
        INSERT INTO jobs (id, title, skill, assignee, state, priority, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of rows) {
        insert.run(
            row.id,
            row.title ?? row.id,
            row.skill ?? null,
            row.assignee ?? null,
            row.state,
            row.priority ?? 5,
            row.createdAt,
            row.updatedAt ?? row.createdAt,
        );
    }
    return { db, handle: { db } };
}

function expectedOrder(rows) {
    return [...rows]
        .sort((a, b) => (b.priority - a.priority) || (a.createdAt - b.createdAt))
        .map((row) => row.id);
}

const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const STATE_SAMPLE = ['ready', 'claimed', 'paused'];

runCase('states: [] 不追加过滤', () => {
    const { handle } = makeDb();
    const got = queryJobRows(handle, { states: [], limit: 500 }).map((row) => row.id);
    assert.deepStrictEqual(got, expectedOrder(BASE_ROWS));
});

runCase('states: ready/claimed 使用参数化 IN', () => {
    const { handle } = makeDb();
    const got = queryJobRows(handle, { states: ['ready', 'claimed'], limit: 500 }).map((row) => row.id);
    const want = expectedOrder(BASE_ROWS.filter((row) => ['ready', 'claimed'].includes(row.state)));
    assert.deepStrictEqual(got, want);
});

runCase('所有过滤条件的 32 种组合都与内存判据一致', () => {
    const { handle } = makeDb();
    for (let mask = 0; mask < 32; mask++) {
        const useStates = Boolean(mask & 1);
        const useAssignee = Boolean(mask & 2);
        const useClaimable = Boolean(mask & 4);
        const useSkill = Boolean(mask & 8);
        const useOpenOnly = Boolean(mask & 16);
        const query = {
            states: useStates ? STATE_SAMPLE : [],
            limit: 500,
        };
        if (useAssignee) query.assignee = 'alice';
        if (useClaimable) query.claimableFor = 'alice';
        if (useSkill) query.skill = 'mine';
        if (useOpenOnly) query.openOnly = true;

        const want = expectedOrder(BASE_ROWS.filter((row) => {
            if (useStates && !STATE_SAMPLE.includes(row.state)) return false;
            if (useAssignee && row.assignee !== 'alice') return false;
            if (useClaimable && !(row.assignee == null || row.assignee === 'alice')) return false;
            if (useSkill && row.skill !== 'mine') return false;
            if (useOpenOnly && TERMINAL.has(row.state)) return false;
            return true;
        }));
        const got = queryJobRows(handle, query).map((row) => row.id);
        assert.deepStrictEqual(got, want, `mask=${mask}`);
    }
});

runCase('assignee / claimableFor / skill / openOnly 单独生效', () => {
    const { handle } = makeDb();
    assert.deepStrictEqual(
        queryJobRows(handle, { assignee: 'alice', limit: 500 }).map((row) => row.id),
        expectedOrder(BASE_ROWS.filter((row) => row.assignee === 'alice')),
    );
    assert.deepStrictEqual(
        queryJobRows(handle, { claimableFor: 'alice', limit: 500 }).map((row) => row.id),
        expectedOrder(BASE_ROWS.filter((row) => row.assignee == null || row.assignee === 'alice')),
    );
    assert.deepStrictEqual(
        queryJobRows(handle, { skill: 'mine', limit: 500 }).map((row) => row.id),
        expectedOrder(BASE_ROWS.filter((row) => row.skill === 'mine')),
    );
    assert.deepStrictEqual(
        queryJobRows(handle, { openOnly: true, limit: 500 }).map((row) => row.id),
        expectedOrder(BASE_ROWS.filter((row) => !TERMINAL.has(row.state))),
    );
});

runCase('过滤值只走绑定参数，不改变 SQL 结构', () => {
    const { db, handle } = makeDb();
    const before = Number(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n);
    const injected = "ready') OR 1=1 --";
    assert.deepStrictEqual(queryJobRows(handle, { states: [injected], limit: 500 }), []);
    assert.deepStrictEqual(queryJobRows(handle, { skill: injected, limit: 500 }), []);
    const after = Number(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n);
    assert.equal(after, before);
});

runCase('findJobs 保留 state/assignee 兼容入口', () => {
    const { handle } = makeDb();
    const got = findJobs(handle, { state: 'ready', assignee: 'alice', limit: 500 }).map((row) => row.id);
    assert.deepStrictEqual(got, ['ready-alice-mine']);
});

runCase('limit 默认 200、非法值回默认、上限 500、下限 1', () => {
    const rows = Array.from({ length: 503 }, (_, i) => ({
        id: `row-${String(i).padStart(3, '0')}`,
        state: 'ready',
        assignee: null,
        skill: 'mine',
        priority: 5,
        createdAt: i,
    }));
    const { handle } = makeDb(rows);
    const lengthOf = (query) => queryJobRows(handle, query).length;

    assert.equal(lengthOf({}), 200);
    assert.equal(lengthOf({ limit: undefined }), 200);
    assert.equal(lengthOf({ limit: null }), 200);
    assert.equal(lengthOf({ limit: 0 }), 200);
    assert.equal(lengthOf({ limit: -1 }), 200);
    assert.equal(lengthOf({ limit: Number.NaN }), 200);
    assert.equal(lengthOf({ limit: Number.POSITIVE_INFINITY }), 200);
    assert.equal(lengthOf({ limit: 'not-a-number' }), 200);
    assert.equal(lengthOf({ limit: 1 }), 1);
    assert.equal(lengthOf({ limit: '3' }), 3);
    assert.equal(lengthOf({ limit: 2.9 }), 2);
    assert.equal(lengthOf({ limit: 499 }), 499);
    assert.equal(lengthOf({ limit: 500 }), 500);
    assert.equal(lengthOf({ limit: 501 }), 500);
    assert.equal(lengthOf({ limit: Number.MAX_SAFE_INTEGER }), 500);
});

runCase('countJobsByState 返回真实 SQL 分组计数且不补 0', () => {
    const sparseRows = [
        { id: 'r1', state: 'ready', assignee: null, skill: 'mine', priority: 5, createdAt: 1 },
        { id: 'r2', state: 'ready', assignee: 'alice', skill: 'mine', priority: 5, createdAt: 2 },
        { id: 'd1', state: 'done', assignee: null, skill: 'mine', priority: 5, createdAt: 3 },
    ];
    const { handle } = makeDb(sparseRows);
    const counts = countJobsByState(handle);
    assert.deepStrictEqual(counts, { ready: 2, done: 1 });
    assert.equal(Object.hasOwn(counts, 'claimed'), false);
    assert.equal(Object.hasOwn(counts, 'paused'), false);
    assert.ok(Object.values(counts).every((n) => typeof n === 'number'));
});

runCase('countJobsByState 覆盖现存 9 状态，空库返回空对象', () => {
    const all = makeDb();
    const counts = countJobsByState(all.handle);
    assert.equal(Object.keys(counts).length, 9);
    assert.deepStrictEqual(
        Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))),
        {
            blocked: 1,
            cancelled: 1,
            claimed: 1,
            done: 1,
            failed: 1,
            paused: 1,
            pending: 1,
            ready: 2,
            running: 1,
        },
    );
    const empty = makeDb([]);
    assert.deepStrictEqual(countJobsByState(empty.handle), {});
});

for (const db of opened) {
    try { db.close(); } catch { /* ignore */ }
}

console.log('============================================');
console.log(`${pass}/${pass + fail} 个用例通过`);
console.log('============================================');
process.exit(fail === 0 ? 0 : 1);
