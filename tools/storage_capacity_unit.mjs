import assert from 'node:assert/strict';
import * as storage from '../src/agent/library/storage.js';

let failures = 0;
function test(name, run) {
    try { run(); console.log(`PASS ${name}`); }
    catch (error) { failures++; console.error(`FAIL ${name} ${error.message}`); }
}
test('a double chest uses its actual container slot range', () => {
    const items = Array.from({ length: 30 }, (_, slot) => ({ slot, type: 1, name: 'stone', count: 64 }));
    assert.equal(storage.freeSlotsIn({ inventoryStart: 54, containerItems: () => items }), 24);
});
test('available space includes compatible partially filled stacks', () => {
    const items = Array.from({ length: 27 }, (_, slot) => ({ slot, type: 1, name: 'stone', metadata: 0, count: slot ? 64 : 20 }));
    const window = { inventoryStart: 27, containerItems: () => items };
    assert.equal(storage.capacityForItem(window, { type: 1, name: 'stone', metadata: 0, stackSize: 64 }), 44);
    assert.equal(storage.capacityForItem(window, { type: 2, name: 'dirt', stackSize: 64 }), 0);
});
test('different metadata and NBT do not contribute stack space', () => {
    const window = { inventoryStart: 1, containerItems: () => [{ type: 1, metadata: 0, count: 1, nbt: { custom: 'one' } }] };
    assert.equal(storage.capacityForItem(window, { type: 1, metadata: 0, stackSize: 64, nbt: { custom: 'two' } }), 0);
});
test('unstackable items use their actual stack size', () => {
    assert.equal(storage.capacityForItem({ inventoryStart: 54, containerItems: () => [] }, { type: 1, stackSize: 1 }), 54);
});
process.exitCode = failures ? 1 : 0;
