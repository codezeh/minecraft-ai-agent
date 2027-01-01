import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as tar from 'tar';
import spawn from 'cross-spawn';
import { queryList } from '../src/agent/commands/queries.js';

const fetchOriginal = globalThis.fetch;
const search = queryList.find((command) => command.name === '!searchWiki');
try {
    globalThis.fetch = () => Promise.resolve(new Response(
        '<div class="mw-parser-output"><p>Oak &amp; stone</p><table class="navbox"><tr><td>skip</td></tr></table><section><p>Tools</p></section></div>',
    ));
    const result = await search.perform({}, 'Oak');
    assert.equal(result, 'Oak & stoneTools');
    console.log('PASS wiki queries still parse entities, select content and remove navigation boxes');
    globalThis.fetch = () => Promise.resolve(new Response(
        '<p>outside</p><div class="mw-parser-output extra"><div class="mw-parser-output">Nested</div><table class="extra navbox"><tr><td>skip</td></tr></table><p>Tail</p></div>',
    ));
    assert.equal(await search.perform({}, 'Nested'), 'NestedTail');
    console.log('PASS nested wiki content is included once and unrelated content is excluded');
    globalThis.fetch = () => Promise.resolve(new Response(
        '<div class="mw-parser-output">' + '<div>'.repeat(20000) + 'deep' + '</div>'.repeat(20000) + '</div>',
    ));
    assert.equal(await search.perform({}, 'Deep'), 'deep');
    console.log('PASS deeply nested wiki text does not exhaust the JavaScript call stack');
    globalThis.fetch = () => Promise.resolve(new Response('', { status: 404 }));
    assert.match(await search.perform({}, 'Unknown'), /not found/);
    console.log('PASS missing wiki pages retain their expected result');
} finally { globalThis.fetch = fetchOriginal; }

const dir = mkdtempSync(join(tmpdir(), 'dependency-compat-'));
try {
    const source = join(dir, 'source');
    const target = join(dir, 'target');
    mkdirSync(source);
    mkdirSync(target);
    writeFileSync(join(source, 'fixture.txt'), 'native installation fixture');
    const archive = join(dir, 'fixture.tar');
    await tar.c({ cwd: source, file: archive }, ['fixture.txt']);
    await tar.x({ cwd: target, file: archive });
    assert.equal(readFileSync(join(target, 'fixture.txt'), 'utf8'), 'native installation fixture');
    console.log('PASS native-installer archive creation and extraction remain compatible');
    const child = spawn.sync(process.execPath, ['-e', 'console.log(process.argv[1])', 'spaces & quotes" and \\'], { encoding: 'utf8' });
    assert.equal(child.status, 0);
    assert.equal(child.stdout.trim(), 'spaces & quotes" and \\');
    console.log('PASS process spawning preserves arguments containing shell metacharacters');
} finally { rmSync(dir, { recursive: true, force: true }); }
