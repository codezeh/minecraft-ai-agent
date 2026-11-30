#!/usr/bin/env node
/**
 * board 域契约单测（`*_unit.mjs`，会被 tools/unit_all.mjs 自动发现）。
 *
 * 事实来源：
 *   · src/api/board.js           —— zod 契约
 *   · src/api/index.js           —— EVENT_SCHEMAS / SCHEMAS 接线
 *   · src/agent/library/board_server.js —— 三个真实 socket 事件形状
 *   · src/agent/library/board_store.js  —— JOB_STATE 与 rowToJob()
 *
 * 输出约定：每条用例以行首 PASS/FAIL 开始，unit_all 按 PASS 计数。
 */

import assert from 'node:assert/strict';
import {
    SCHEMAS,
    listEventSchemas,
    parseEvent,
    parseEventResponse,
} from '../src/api/index.js';
import * as boardApi from '../src/api/board.js';
import { JOB_STATE, rowToJob, openBoard } from '../src/agent/library/board_store.js';
import { attachBoardServer } from '../src/agent/library/board_server.js';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
let passed = 0;
let failed = 0;

const check = (name, fn) => {
    try {
        fn();
        passed += 1;
        console.log(`  PASS  ${name}`);
    } catch (e) {
        failed += 1;
        console.log(`  FAIL  ${name}`);
        console.log(`        -> ${e?.message ?? e}`);
    }
};

const issueText = (error) => (error?.issues ?? [])
    .map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('; ');

function parseSchemaOk(schema, payload, label = 'payload') {
    assert.ok(schema, `${label} schema is missing`);
    const parsed = schema.safeParse(payload);
    assert.equal(parsed.success, true, `${label} should parse: ${issueText(parsed.error)}`);
    return parsed.data;
}

function parseSchemaRejected(schema, payload, field) {
    assert.ok(schema, 'schema is missing');
    const parsed = schema.safeParse(payload);
    assert.equal(parsed.success, false, `expected rejection for ${field}`);
    const reason = issueText(parsed.error);
    assert.ok(reason.includes(field), `rejection should name ${field}: ${reason}`);
    return reason;
}

function parseEventOk(event, payload) {
    const r = parseEvent(event, payload);
    assert.equal(r.ok, true, r.ok ? '' : r.reason);
    return r.data;
}

function parseEventResponseOk(event, payload) {
    const r = parseEventResponse(event, payload);
    assert.equal(r.ok, true, r.ok ? '' : r.reason);
    return r.data;
}

function validJob(overrides = {}) {
    return {
        id: 'j_20261130_0001_abcd',
        kind: 'personal',
        parentId: null,
        title: 'Mine oak logs',
        skill: 'mine',
        args: { block: 'oak_log', count: 3 },
        why: null,
        priority: 5,
        source: 'unit-test',
        assignee: null,
        requires: null,
        claims: [],
        state: 'ready',
        attempts: 0,
        maxAttempts: 3,
        lease: { owner: null, until: null },
        progress: null,
        checkpoint: null,
        result: null,
        interrupted: null,
        notBefore: null,
        repeat: null,
        dependsOn: null,
        createdAt: 1764500000000,
        updatedAt: 1764500000000,
        ...overrides,
    };
}

console.log('board read-path contract unit');

check('BOARD_STATES matches board_store.JOB_STATE exactly', () => {
    const fromStore = Object.values(JOB_STATE);
    assert.deepEqual(fromStore, [
        'pending', 'ready', 'claimed', 'running', 'paused',
        'blocked', 'done', 'failed', 'cancelled',
    ]);
    assert.deepEqual(boardApi.BOARD_STATES, fromStore);
});

check('BoardJobView accepts rowToJob() output with merged lease and repeat', () => {
    const job = rowToJob({
        id: 'j_row_to_job',
        kind: 'personal',
        parentId: null,
        title: 'Mine oak logs',
        skill: 'mine',
        args: '{"block":"oak_log","count":3}',
        why: null,
        priority: 5,
        source: 'unit-test',
        assignee: 'worker-a',
        requires: null,
        claims: '[]',
        state: 'running',
        attempts: 1,
        maxAttempts: 3,
        lease_owner: 'worker-a',
        lease_until: 1764500010000,
        progress: '{"count":1,"want":3,"item":"oak_log","futureField":true}',
        checkpoint: '{"attemptSeq":2}',
        result: '{"code":null,"message":null}',
        interrupted: null,
        notBefore: null,
        repeat_ms: 60000,
        dependsOn: null,
        createdAt: 1764500000000,
        updatedAt: 1764500005000,
    });
    assert.deepEqual(job.lease, { owner: 'worker-a', until: 1764500010000 });
    assert.deepEqual(job.repeat, { everyMs: 60000 });
    parseSchemaOk(boardApi.BoardJobView, job, 'rowToJob() output');
});

check('BoardListRequest accepts full filter shape and unknown extension fields', () => {
    parseSchemaOk(boardApi.BoardListRequest, {
        scope: 'all',
        state: 'running',
        states: ['ready', 'claimed'],
        mine: 'worker-a',
        skill: 'mine',
        openOnly: true,
        limit: 500,
        futureClientHint: 'kept-loose',
    });
});

check('board:list accepts states:null used by the real board client', () => {
    parseEventOk('board:list', { scope: 'mine', mine: 'worker-a', states: null });
});

check('board:list rejects unknown scope and names scope', () => {
    const r = parseEvent('board:list', { scope: 'somebody-else', mine: 'worker-a' });
    assert.equal(r.ok, false);
    assert.ok(r.reason.includes('scope'), r.reason);
});

check('board:list rejects limit outside 1..500 and names limit', () => {
    const r = parseEvent('board:list', { scope: 'all', limit: 501 });
    assert.equal(r.ok, false);
    assert.ok(r.reason.includes('limit'), r.reason);
});

check('board:list rejects unknown state in states[] and names states', () => {
    const r = parseEvent('board:list', { scope: 'all', states: ['not-a-state'] });
    assert.equal(r.ok, false);
    assert.ok(r.reason.includes('states'), r.reason);
});

check('BoardGetRequest accepts both a bare string id and {id}', () => {
    parseEventOk('board:get', 'j_20261130_0001_abcd');
    parseEventOk('board:get', { id: 'j_20261130_0001_abcd', futureClientHint: true });
});

check('BoardSetStateRequest accepts every JOB_STATE', () => {
    for (const state of [
        'pending', 'ready', 'claimed', 'running', 'paused',
        'blocked', 'done', 'failed', 'cancelled',
    ]) {
        parseSchemaOk(boardApi.BoardSetStateRequest, {
            id: 'j_20261130_0001_abcd',
            state,
            reason: 'unit-test',
            attemptSeq: 1,
        }, state);
    }
});

check('board:set-state rejects unknown state and names state', () => {
    const r = parseEvent('board:set-state', { id: 'j_1', state: 'waiting' });
    assert.equal(r.ok, false);
    assert.ok(r.reason.includes('state'), r.reason);
});

check('board:list success response passes', () => {
    parseEventResponseOk('board:list', {
        ok: true,
        jobs: [validJob(), validJob({ id: 'j_2', state: 'blocked', lease: { owner: 'bot-a', until: 1764500010000 } })],
        scope: 'all',
    });
});

check('board:list failure response passes', () => {
    parseEventResponseOk('board:list', { ok: false, code: 'TOO_MUCH', reason: 'limit invalid' });
});

check('board:get success response accepts a job or null', () => {
    parseEventResponseOk('board:get', { ok: true, job: validJob() });
    parseEventResponseOk('board:get', { ok: true, job: null });
});

check('board:get failure response passes', () => {
    parseEventResponseOk('board:get', { ok: false, reason: 'database unavailable' });
});

check('board:set-state success response passes', () => {
    parseEventResponseOk('board:set-state', { ok: true, job: validJob({ state: 'paused' }) });
});

check('board:set-state failure response passes', () => {
    parseEventResponseOk('board:set-state', { ok: false, code: 'LEASE_STALE', reason: 'stale attempt' });
});

check('BoardAddRequest accepts a valid add payload and rejects missing skill/priority', () => {
    const parsed = parseEventOk('board:add', {
        skill: 'collect',
        args: { block: 'oak_log' },
        state: 'ready',
        priority: 5,
        maxAttempts: 3,
        futureClientHint: true,
    });
    assert.equal(parsed.skill, 'collect');
    assert.equal(parsed.priority, 5);

    const missing = parseEvent('board:add', { args: {} });
    assert.equal(missing.ok, false);
    assert.ok(missing.reason.includes('skill'), missing.reason);

    const high = parseEvent('board:add', { skill: 'collect', priority: 99 });
    assert.equal(high.ok, false);
    assert.ok(high.reason.includes('priority'), high.reason);
});

check('board:add success/failure responses pass contract', () => {
    parseEventResponseOk('board:add', { ok: true, id: validJob().id, job: validJob() });
    parseEventResponseOk('board:add', { ok: false, code: 'NO_TARGET', reason: 'parent missing' });
});

check('board:list response rejects a job missing id and names jobs.0.id', () => {
    const job = validJob();
    delete job.id;
    const r = parseEventResponse('board:list', { ok: true, jobs: [job], scope: 'all' });
    assert.equal(r.ok, false);
    assert.ok(r.reason.includes('jobs.0.id'), r.reason);
});

check('all four board socket events are registered', () => {
    const events = new Set(listEventSchemas());
    for (const evt of ['board:add', 'board:list', 'board:get', 'board:set-state']) {
        assert.ok(events.has(evt), `${evt} is not registered`);
    }
});

check('SCHEMAS contains every generated board contract type', () => {
    for (const name of [
        'BoardJobView', 'BoardAddRequest', 'BoardAddResponse',
        'BoardListRequest', 'BoardListResponse',
        'BoardGetRequest', 'BoardGetResponse',
        'BoardSetStateRequest', 'BoardSetStateResponse', 'BoardScope',
    ]) {
        assert.ok(Object.prototype.hasOwnProperty.call(SCHEMAS, name), `${name} missing from SCHEMAS`);
    }
});

const checkAsync = async (name, fn) => {
    try {
        await fn();
        passed += 1;
        console.log(`  PASS  ${name}`);
    } catch (e) {
        failed += 1;
        console.log(`  FAIL  ${name}`);
        console.log(`        -> ${e?.message ?? e}`);
    }
};

await checkAsync('real board_server rejects dirty requests before business logic with BAD_REQUEST', async () => {
    const root = mkdtempSync(join(os.tmpdir(), 'board-contract-runtime-'));
    const boardDir = join(root, 'bot');
    mkdirSync(boardDir, { recursive: true });
    const opened = openBoard(boardDir);
    const handlers = new Map();
    const serverSocket = { on: (event, fn) => handlers.set(event, fn), data: { role: 'panel' } };
    const io = { on: (event, fn) => { if (event === 'connection') fn(serverSocket); }, emit() {} };
    const server = attachBoardServer({
        io,
        db: opened.db,
        registry: new Map(),
        validateArgs: (_skill, args) => ({ ok: true, args: args ?? {} }),
    });
    const call = (event, payload) => new Promise((resolve) => {
        const handler = handlers.get(event);
        assert.ok(handler, `${event} handler missing`);
        handler(payload, resolve);
    });
    try {
        const listAck = await call('board:list', { scope: 'not-a-scope' });
        assert.equal(listAck.ok, false);
        assert.equal(listAck.code, 'BAD_REQUEST');
        assert.ok(String(listAck.reason).includes('scope'), listAck.reason);

        const getAck = await call('board:get', { id: '' });
        assert.equal(getAck.ok, false);
        assert.equal(getAck.code, 'BAD_REQUEST');
        assert.ok(String(getAck.reason).includes('id'), getAck.reason);

        const setAck = await call('board:set-state', { id: 'j1', state: 'not-a-state' });
        assert.equal(setAck.ok, false);
        assert.equal(setAck.code, 'BAD_REQUEST');
        assert.ok(String(setAck.reason).includes('state'), setAck.reason);
    } finally {
        try { server.stop(); } catch { /* ignore */ }
        try { opened.db.close?.(); } catch { /* ignore */ }
        try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }
});

console.log(`\n${passed} PASS / ${failed} FAIL`);
process.exit(failed === 0 ? 0 : 1);