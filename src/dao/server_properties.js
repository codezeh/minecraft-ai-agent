import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cache = new Map();

function unescapeProperty(text) {
    return text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_match, value) => {
        if (value.startsWith('u') && value.length === 5) return String.fromCharCode(parseInt(value.slice(1), 16));
        return ({ t: '\t', r: '\r', n: '\n', f: '\f' })[value] ?? value;
    });
}

/** Java properties 的最后一个键生效，支持分隔符、转义和续行。 */
export function parseProperties(text) {
    const values = {};
    let logical = '';
    for (const physical of (String(text ?? '') + '\n').split(/\r\n|\n|\r/)) {
        if (!logical && /^[#!]/.test(physical.trimStart())) continue;
        logical += physical.trimStart();
        const slashes = /\\+$/.exec(logical)?.[0].length ?? 0;
        if (slashes % 2) { logical = logical.slice(0, -1); continue; }
        const line = logical;
        logical = '';
        if (!line || line.startsWith('#') || line.startsWith('!')) continue;
        let i = 0;
        for (; i < line.length; i++) {
            if (line[i] === '\\') { i++; continue; }
            if (/[=:\t\f ]/.test(line[i])) break;
        }
        const key = unescapeProperty(line.slice(0, i));
        let start = i;
        while (/[\t\f ]/.test(line[start] ?? '') && start < line.length) start++;
        if (line[start] === '=' || line[start] === ':') start++;
        while (/[\t\f ]/.test(line[start] ?? '') && start < line.length) start++;
        Object.defineProperty(values, key, { value: unescapeProperty(line.slice(start).trimEnd()), enumerable: true, writable: true, configurable: true });
    }
    return values;
}

export function serverPropertiesCandidates({ root = PROJECT_ROOT, env = process.env, includeTest = true } = {}) {
    const candidates = [];
    for (const key of ['MC_SERVER_PROPERTIES', 'MC_SERVER_PROPS']) {
        if (String(env[key] ?? '').trim()) return [path.resolve(env[key].trim())];
    }
    if (String(env.MC_SERVER_DIR ?? '').trim()) {
        const dir = path.resolve(env.MC_SERVER_DIR.trim());
        return [path.join(dir, 'server.properties'), path.join(dir, 'config/server.properties')];
    }
    const data = env.MINDCRAFT_DATA_ROOT ? path.resolve(root, env.MINDCRAFT_DATA_ROOT) : path.join(root, 'data');
    const directories = [path.join(data, 'server')];
    if (includeTest) directories.push(path.join(data, 'server-test'));
    if (!env.MINDCRAFT_DATA_ROOT) {
        directories.push(path.join(root, 'server'));
        if (includeTest) directories.push(path.join(root, 'server-test'));
    }
    for (const dir of directories) {
        candidates.push(path.join(dir, 'server.properties'), path.join(dir, 'config/server.properties'));
    }
    return [...new Set(candidates)];
}

export function serverPropertiesPath(opts = {}) {
    const candidates = serverPropertiesCandidates({ ...opts, includeTest: false });
    return candidates.find(file => existsSync(file)) ?? candidates[0];
}

export function loadServerPropertiesFrom(file) {
    try {
        const stat = statSync(file);
        const hit = cache.get(file);
        if (hit && hit.mtimeMs === stat.mtimeMs && hit.ctimeMs === stat.ctimeMs && hit.size === stat.size) {
            return { file, values: { ...hit.values }, ok: true };
        }
        const values = parseProperties(readFileSync(file, 'utf8'));
        if (cache.size >= 128) cache.delete(cache.keys().next().value);
        cache.set(file, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, values });
        return { file, values: { ...values }, ok: true };
    } catch (error) {
        return { file, values: {}, ok: false, missing: error?.code === 'ENOENT', error };
    }
}

export function loadServerProperties(opts = {}) {
    for (const file of serverPropertiesCandidates(opts)) {
        const result = loadServerPropertiesFrom(file);
        if (result.ok) return result;
    }
    return { file: null, values: {}, ok: false };
}
