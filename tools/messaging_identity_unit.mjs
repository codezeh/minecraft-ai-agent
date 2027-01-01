import assert from 'node:assert/strict';
import { registerMessagingController } from '../src/controller/messaging_controller.js';

const handlers = new Map();
const broadcasts = [];
const output = [];
let current = true;
const socket = { data: { role: 'agent', agentName: 'Alice' }, on: (event, handler) => handlers.set(event, handler) };
registerMessagingController(socket, {
    CONTROL_CODE: {}, ackFn: (fn) => fn, botOutputBuffers: new Map(), deliverSendMessage() {},
    io: { emit: (...args) => broadcasts.push(args) },
    isAgentIdentity: () => true,
    agentNameOfSocket: () => current ? 'Alice' : null,
    knownAgent: (name) => ['Alice', 'Bob'].includes(name) ? name : null,
    pushBotOutput: (...args) => output.push(args), takeToken: () => true,
});

handlers.get('bot-output')('Bob', 'forged output');
handlers.get('agent-event')('Bob', { kind: 'forged event' });
assert.equal(output.length, 0, 'Alice must not write output as Bob');
assert.equal(broadcasts.length, 0, 'Alice must not broadcast an event as Bob');
console.log('PASS cross-agent output and events are rejected');

handlers.get('bot-output')('Alice', 'real output');
handlers.get('agent-event')('Alice', { kind: 'real event' });
assert.deepEqual(output, [['Alice', 'real output']]);
assert.equal(broadcasts.length, 2);
console.log('PASS the current agent channel can publish its own output');

current = false;
handlers.get('bot-output')('Alice', 'stale channel');
handlers.get('agent-event')('Alice', { kind: 'stale event' });
assert.equal(broadcasts.length, 2);
console.log('PASS replaced or unbound channels cannot publish output');
