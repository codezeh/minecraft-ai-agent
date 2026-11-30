/**
 * event-log service/logic 壳测试：limit、只读、错误映射与公开投影。
 */
import * as E from '../src/api/event-log.js';
import { events } from '../src/service/events.js';
import { registerService, __unregisterForTests } from '../src/service/registry.js';
import { createLocalEventsImpl, normalizeEventsLimit, projectEventRow } from '../src/logic/events/local.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};

check('limit default/max/invalid match the old contract', normalizeEventsLimit(undefined).limit === 200
    && normalizeEventsLimit(9999).limit === 500
    && normalizeEventsLimit(0).reason === 'limit-invalid');
check('projectEventRow drops sourceIp/payloadOk', (() => {
    const row = projectEventRow({ id: 'e', worldId: null, avatarId: null, kind: 'chat.say', payload: {}, at: 1, sourceIp: 'x', payloadOk: true });
    return !Object.hasOwn(row, 'sourceIp') && !Object.hasOwn(row, 'payloadOk');
})());

const calls = [];
const impl = createLocalEventsImpl({
    readers: {
        sinceEvents(since, opts) {
            calls.push(['since', since, opts]);
            return [{ id: 'e', worldId: null, avatarId: null, kind: 'chat.say', payload: {}, at: 1, sourceIp: 'x', payloadOk: true }];
        },
        statsByKind(opts) {
            calls.push(['stats', opts]);
            return [{ kind: 'chat.say', count: 1, firstAt: 1, lastAt: 1 }];
        },
    },
});
const since = impl.since({ since: 0, limit: 9999 });
check('since passes readOnly and current cursor options', since.ok === true && since.limit === 500
    && calls[0][2].readOnly === true && calls[0][2].limit === 500);
check('since returns only public fields', since.ok && since.events[0].sourceIp === undefined
    && E.EventsSinceResponse.safeParse(since).success);
const stats = impl.stats({ worldId: 'w-1' });
check('stats passes readOnly and returns public kind stats', stats.ok === true
    && calls[1][1].readOnly === true && E.EventsStatsResponse.safeParse(stats).success);

const bad = createLocalEventsImpl({
    sinceEvents: () => { const e = new Error('bad'); e.code = 'SINCE_INVALID'; throw e; },
    statsByKind: () => { throw new Error('boom'); },
});
check('since maps SINCE_INVALID to legacy reason', bad.since({ since: -1 }).reason === 'since-invalid');
check('stats maps arbitrary errors to internal', bad.stats({}).reason === 'internal');

registerService(events, impl, { implName: 'events/local-test' });
try {
    const out = events.since({ since: 0 });
    check('service facade forwards event query', out.ok === true && out.count === 1);
} finally {
    __unregisterForTests(events);
}

console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);