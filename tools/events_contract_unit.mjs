/**
 * event-log 契约单元测试：面板行不得泄漏 sourceIp / payloadOk。
 */
import * as E from '../src/api/event-log.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? `   ${detail}` : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? `   ${detail}` : ''}`); }
};

const row = { id: 'ev-1', worldId: null, avatarId: null, kind: 'chat.say', payload: { text: 'hi' }, at: 1 };
check('EventLogRow accepts the public six-field view', E.EventLogRow.safeParse(row).success);
check('EventLogRow rejects sourceIp', !E.EventLogRow.safeParse({ ...row, sourceIp: '127.0.0.1' }).success);
check('EventLogRow rejects payloadOk', !E.EventLogRow.safeParse({ ...row, payloadOk: true }).success);
check('EventsSince accepts the current success shape', E.EventsSinceResponse.safeParse({
    ok: true, events: [row], count: 1, limit: 200,
}).success);
check('EventsSince rejects a row with sourceIp', !E.EventsSinceResponse.safeParse({
    ok: true, events: [{ ...row, sourceIp: '127.0.0.1' }], count: 1, limit: 200,
}).success);
check('EventsSince accepts the current failure shape', E.EventsSinceResponse.safeParse({ ok: false, reason: 'internal' }).success);
check('Event cursor accepts number and tuple forms', E.EventLogCursor.safeParse(10).success
    && E.EventLogCursor.safeParse({ at: 10, id: 'ev-1' }).success);
check('EventsStats accepts the current success shape', E.EventsStatsResponse.safeParse({
    ok: true, kinds: [{ kind: 'chat.say', count: 2, firstAt: 1, lastAt: 2 }],
}).success);
check('EventsStats accepts the current failure shape', E.EventsStatsResponse.safeParse({ ok: false, reason: 'internal' }).success);

console.log(`合计：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);