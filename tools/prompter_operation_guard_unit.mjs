import assert from 'node:assert/strict';
import { Agent } from '../src/agent/agent.js';
import { Prompter } from '../src/models/prompter.js';

void Agent;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture(run) {
    const prompter = Object.create(Prompter.prototype);
    prompter.agent = { name: 'guard-fixture', history: { getHistory: () => [], memory: 'existing memory' } };
    prompter.profile = { conversing: '', coding: '', saving_memory: '', bot_responder: '' };
    prompter.checkCooldown = () => Promise.resolve();
    prompter.replaceStrings = () => Promise.resolve('fixture prompt');
    prompter._saveLog = () => Promise.resolve();
    prompter.code_model = prompter.chat_model = { sendRequest: run };
    return prompter;
}

let failures = 0;
async function test(name, run) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name} ${error.message}`); }
}

await test('subsecond operation budgets are never raised to a full second', () => {
    const options = Prompter.prototype._callOptions.call({}, { deadline: Date.now() + 40 });
    assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 40);
});

for (const [method, args] of [
    ['promptConvoResult', [[]]], ['promptCodingResult', [[]]],
    ['promptMemSavingResult', [[]]], ['promptShouldRespondToBotResult', ['hello']],
]) {
    await test(`${method} rechecks cancellation after cooldown before sending`, async () => {
        const controller = new AbortController();
        let calls = 0;
        const prompter = fixture(() => { calls++; return Promise.resolve('generated'); });
        prompter.checkCooldown = () => { controller.abort(); return Promise.resolve(); };
        const result = await prompter[method](...args, { signal: controller.signal });
        assert.equal(calls, 0);
        assert.equal(result.status, 'cancelled');
    });
    await test(`${method} discards a result received after the absolute deadline`, async () => {
        const prompter = fixture(async () => { await delay(35); return 'generated'; });
        const result = await prompter[method](...args, { deadline: Date.now() + 15 });
        assert.equal(result.status, 'timeout');
        assert.equal(result.hasContent, false);
    });
}

await test('late cancelled coding responses cannot become executable code', async () => {
    const controller = new AbortController();
    const prompter = fixture(() => { controller.abort(); return Promise.resolve('```js\nreturn 42;\n```'); });
    const result = await prompter.promptCodingResult([], { signal: controller.signal });
    assert.equal(result.status, 'cancelled');
    assert.equal(result.hasContent, false);
    assert.equal(prompter.awaiting_coding, false);
});

await test('a live operation still returns its complete model content', async () => {
    const prompter = fixture(() => Promise.resolve('complete response'));
    const result = await prompter.promptCodingResult([], { deadline: Date.now() + 1000 });
    assert.equal(result.status, 'ok');
    assert.equal(result.content, 'complete response');
});

await test('two conversations starting in the same clock tick still supersede in order', async () => {
    const completions = [];
    const prompter = fixture(() => new Promise(resolve => completions.push(resolve)));
    const realNow = Date.now;
    Date.now = () => 123456;
    try {
        const old = prompter.promptConvoResult([]);
        await delay(0);
        const latest = prompter.promptConvoResult([]);
        await delay(0);
        assert.equal(completions.length, 2);
        completions[1]('new reply');
        const fresh = await latest;
        completions[0]('old reply');
        const stale = await old;
        assert.equal(fresh.content, 'new reply');
        assert.equal(stale.status, 'cancelled');
        assert.equal(stale.hasContent, false);
    } finally { Date.now = realNow; }
});

await test('a newer conversation cancels the obsolete provider request', async () => {
    let calls = 0;
    let releaseOld;
    let aborted = false;
    const prompter = fixture((_turns, _prompt, _stop, options) => {
        if (++calls > 1) return Promise.resolve('new reply');
        return new Promise(resolve => {
            releaseOld = () => resolve('old reply');
            options.signal?.addEventListener('abort', () => { aborted = true; resolve('cancelled reply'); }, { once: true });
        });
    });
    const old = prompter.promptConvoResult([]);
    await delay(0);
    try {
        const latest = await prompter.promptConvoResult([]);
        assert.equal(latest.content, 'new reply');
        assert.equal(aborted, true, 'the obsolete provider call must receive cancellation');
    } finally { releaseOld(); await old; }
});
process.exitCode = failures ? 1 : 0;
