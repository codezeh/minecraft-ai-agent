/** config 域的本地实现：读取、值校验、CAS、备份、settings.js 定向改写。 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConfigError, CONFIG_ERROR } from '../../model/config_error.js';
import { GROUP_META, SCHEMA, SETTINGS_KEYS } from './schema.js';
import { fileMtime, hashOfText, readTextOrNull, writeFileWithBackup } from './io.js';
import {
    readServerOnlineMode as defaultReadServerOnlineMode,
    resolveIdentityPolicy as defaultResolveIdentityPolicy,
} from './policy.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MC_ROOT = join(HERE, '..', '..', '..');
const REPO_ROOT = join(MC_ROOT, '..');

/** 默认路径与旧 config_center 完全一致。 */
export const CONFIG_PATHS = Object.freeze({
    network: join(REPO_ROOT, 'config', 'network.json'),
    backup: join(REPO_ROOT, 'config', 'backup.json'),
    settings: join(MC_ROOT, 'settings.js'),
    backupLog: join(REPO_ROOT, 'data', 'logs', 'backup-auto.log'),
});

function readJson(file, fallback) {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
        if (e?.code === 'ENOENT') return fallback;
        throw new ConfigError(CONFIG_ERROR.BAD_JSON, `${file} 不是合法 JSON：${e.message}`);
    }
}

function readSettingsText(file) {
    if (!existsSync(file)) {
        throw new ConfigError(CONFIG_ERROR.WRITE_FAILED, `找不到 ${file}`);
    }
    return readFileSync(file, 'utf8');
}

function readScalar(text, key) {
    const m = new RegExp(`^\\s*"${key}"\\s*:\\s*("((?:[^"\\\\\\n]|\\\\.)*)"|true|false|-?\\d+(?:\\.\\d+)?)`, 'm').exec(text);
    if (!m) return undefined;
    const raw = m[1];
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (raw.startsWith('"')) return m[2].replace(/\\(.)/g, '$1');
    return Number(raw);
}

function pickSettings(text, keys) {
    const out = {};
    for (const k of keys) {
        const v = readScalar(text, k);
        if (v !== undefined) out[k] = v;
    }
    return out;
}

function patchSettingsText(text, group, patch) {
    let out = text;
    for (const [key, value] of Object.entries(patch)) {
        if (!SETTINGS_KEYS[group]?.includes(key)) {
            throw new ConfigError(CONFIG_ERROR.UNKNOWN_KEY, `settings.js 里没有归本模块管理的键：${key}`);
        }
        const literal = typeof value === 'string' ? JSON.stringify(value) : String(value);
        const re = new RegExp(`^([ \\t]*"${key}"[ \\t]*:[ \\t]*)(?:"(?:[^"\\\\\\n]|\\\\.)*"|true|false|-?\\d+(?:\\.\\d+)?)`, 'm');
        const hits = out.match(new RegExp(re.source, 'gm'));
        if (!hits || hits.length !== 1) {
            throw new ConfigError(CONFIG_ERROR.WRITE_FAILED,
                `settings.js 里 "${key}" 出现 ${hits ? hits.length : 0} 次（应当是 1 次），拒绝盲改`);
        }
        out = out.replace(re, (_m, head) => head + literal);
    }
    return out;
}

async function verifySettingsLoadableDefault(settingsPath) {
    const url = `${pathToFileURL(settingsPath).href}?v=${Date.now()}`;
    // eslint-disable-next-line no-restricted-syntax -- settings.js 是运行期数据文件，不是分层源码 import；验证器必须按路径加载。
    const mod = await import(url);
    if (!mod?.default || typeof mod.default !== 'object') {
        throw new ConfigError(CONFIG_ERROR.SETTINGS_INVALID, 'settings.js 能加载但 default export 不是对象');
    }
    return mod.default;
}
function validateValue(group, key, value) {
    const spec = SCHEMA[group]?.[key];
    if (!spec) throw new ConfigError(CONFIG_ERROR.UNKNOWN_KEY, `未知配置项：${group}.${key}`);
    const where = `${group}.${key}`;

    if (spec.kind === 'bool') {
        if (typeof value !== 'boolean') throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 必须是 true/false`);
        return value;
    }
    if (spec.kind === 'enum') {
        if (!spec.values.includes(value)) {
            throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 只能是 ${spec.values.join(' / ')}`);
        }
        return value;
    }
    if (spec.kind === 'int') {
        const n = typeof value === 'number' ? value : Number(value);
        if (!Number.isInteger(n)) throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 必须是整数`);
        if (n < spec.min || n > spec.max) {
            throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 必须在 ${spec.min} ~ ${spec.max} 之间（收到 ${n}）`);
        }
        return n;
    }
    if (spec.kind === 'string') {
        if (typeof value !== 'string') throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 必须是字符串`);
        if (value.length > spec.maxLen) throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 不能超过 ${spec.maxLen} 字符`);
        if (spec.pattern && !spec.pattern.test(value)) {
            throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 含有非法字符（只允许字母数字与 . : _ -）`);
        }
        return value;
    }
    if (spec.kind === 'time') {
        if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
            throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 必须是 HH:mm（00:00 ~ 23:59）`);
        }
        return value;
    }
    if (spec.kind === 'stringArray') {
        if (!Array.isArray(value)) throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 必须是字符串数组`);
        if (value.length > spec.maxItems) {
            throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 最多 ${spec.maxItems} 项`);
        }
        const seen = new Set();
        const out = [];
        for (const raw of value) {
            if (typeof raw !== 'string') throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 里每项都必须是字符串`);
            const item = raw.trim();
            if (!spec.itemPattern.test(item)) {
                throw new ConfigError(CONFIG_ERROR.BAD_VALUE,
                    `${where} 里的 "${item}" 不是合法玩家名（1~16 位字母/数字/下划线）`);
            }
            if (seen.has(item)) continue;
            seen.add(item);
            out.push(item);
        }
        return out;
    }
    throw new ConfigError(CONFIG_ERROR.BAD_VALUE, `${where} 的类型未实现：${spec.kind}`);
}

function tailBackupLog(file, n = 5) {
    try {
        if (!existsSync(file)) return { exists: false, lines: [] };
        const text = readFileSync(file, 'utf8');
        const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
        return { exists: true, lines: lines.slice(-n) };
    } catch (e) {
        return { exists: false, lines: [], error: String(e?.message ?? e).slice(0, 120) };
    }
}

function summarizeProfiles(profileFiles, baseDir) {
    if (!Array.isArray(profileFiles)) return [];
    return profileFiles.map((rel) => {
        const file = String(rel);
        const abs = isAbsolute(file) ? file : join(baseDir, file);
        const item = { file, name: null, api: null, model: null, ok: false };
        try {
            if (!existsSync(abs)) return { ...item, error: '文件不存在' };
            const raw = JSON.parse(readFileSync(abs, 'utf8'));
            return {
                ...item,
                ok: true,
                name: typeof raw.name === 'string' ? raw.name : null,
                api: typeof raw.api === 'string' ? raw.api : null,
                model: typeof raw.model === 'string' ? raw.model : null,
            };
        } catch (e) {
            return { ...item, error: String(e?.message ?? e).slice(0, 120) };
        }
    });
}

function writeJsonFile(file, obj, expectedHash, now) {
    let eol = '\n';
    try {
        const before = readFileSync(file, 'utf8');
        if (before.includes('\r\n')) eol = '\r\n';
    } catch { /* 文件不存在就用 LF */ }
    const body = JSON.stringify(obj, null, 2).replace(/\n/g, eol) + eol;
    return writeFileWithBackup({ file, content: body, expectedHash, now });
}
export function createLocalConfigImpl(deps = {}) {
    const paths = deps.paths ?? CONFIG_PATHS;
    const profileBaseDir = deps.profileBaseDir ?? MC_ROOT;
    const now = deps.now ?? Date.now;
    const readServerOnlineMode = deps.readServerOnlineMode ?? defaultReadServerOnlineMode;
    const resolveIdentityPolicy = deps.resolveIdentityPolicy ?? defaultResolveIdentityPolicy;
    const verifySettingsLoadable = deps.verifySettingsLoadable ?? verifySettingsLoadableDefault;

    function readConfig({ getAgents = () => [], profiles = undefined, profileFiles = undefined } = {}) {
        const networkRaw = readJson(paths.network, { servers: {} });
        const main = networkRaw?.servers?.main ?? {};
        const backupRaw = readJson(paths.backup, {});
        const settingsText = existsSync(paths.settings) ? readSettingsText(paths.settings) : '';

        const network = {
            bind: main.bind ?? 'localhost',
            nic: main.nic ?? '',
            whiteList: main.whiteList === true,
            enforceWhiteList: main.enforceWhiteList === true,
            onlineMode: main.onlineMode === true,
            players: Array.isArray(main.players) ? main.players.slice() : [],
        };
        const identity = { ...pickSettings(settingsText, SETTINGS_KEYS.identity) };
        const backup = {
            enabled: backupRaw.enabled !== false,
            onServerStop: backupRaw.onServerStop !== false,
            excludeSecrets: backupRaw.excludeSecrets !== false,
            dailyAt: typeof backupRaw.dailyAt === 'string' ? backupRaw.dailyAt : '04:30',
            keep: Number.isFinite(Number(backupRaw.keep)) ? Number(backupRaw.keep) : 7,
        };
        const runtime = { ...pickSettings(settingsText, SETTINGS_KEYS.runtime) };

        const onlineModeProbe = readServerOnlineMode();
        const actualOnlineMode = onlineModeProbe?.onlineMode ?? null;
        const policy = resolveIdentityPolicy({
            onlineMode: actualOnlineMode,
            offlineOwnerMode: identity.offline_owner_mode,
            sessionMinutes: identity.offline_session_minutes,
        });
        const profilesOut = Array.isArray(profiles)
            ? profiles
            : summarizeProfiles(profileFiles, profileBaseDir);

        return {
            network,
            identity,
            backup,
            runtime,
            meta: {
                groups: GROUP_META,
                policy: {
                    ...policy,
                    desiredOnlineMode: network.onlineMode,
                    actualOnlineMode,
                    onlineModeSource: onlineModeProbe?.source ?? 'unknown',
                    propsPath: onlineModeProbe?.propsPath ?? null,
                },
                pendingApply: {
                    network: actualOnlineMode !== null && actualOnlineMode !== network.onlineMode,
                },
                backupLogTail: tailBackupLog(paths.backupLog, 5),
                agents: typeof getAgents === 'function' ? getAgents() : [],
                profiles: Array.isArray(profilesOut) ? profilesOut : [],
            },
        };
    }

    function groupValues(group) {
        const all = readConfig();
        return all[group] ?? {};
    }

    async function updateConfigGroup(group, patch, io = {}) {
        const log = io.log ?? console.log;
        const warn = io.warn ?? console.warn;
        const confirmed = io.confirm === true;

        if (!GROUP_META[group]) {
            throw new ConfigError(CONFIG_ERROR.BAD_GROUP, `未知配置组：${group}（只有 ${Object.keys(GROUP_META).join(' / ')}）`);
        }
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new ConfigError(CONFIG_ERROR.BAD_VALUE, '请求体必须是对象（部分更新，只包含要改的键）');
        }
        const keys = Object.keys(patch);
        if (!keys.length) throw new ConfigError(CONFIG_ERROR.BAD_VALUE, '没有任何要改的键');

        const applied = {};
        for (const k of keys) applied[k] = validateValue(group, k, patch[k]);

        if (group === 'network') {
            const current = readJson(paths.network, { servers: { main: {} } })?.servers?.main ?? {};
            const nextBind = applied.bind ?? current.bind ?? 'localhost';
            const nextNic = applied.nic ?? current.nic ?? '';
            if (nextBind === 'custom' && !String(nextNic).trim()) {
                throw new ConfigError(CONFIG_ERROR.BAD_VALUE, 'bind = custom 时必须填 nic（要绑的网卡地址，如 192.168.1.23）');
            }
        }

        if (group === 'network' || group === 'backup') {
            const file = group === 'network' ? paths.network : paths.backup;
            const beforeRaw = readTextOrNull(file);
            const obj = readJson(file, group === 'network' ? { servers: { main: {} } } : {});
            if (group === 'network') {
                if (!obj.servers) obj.servers = {};
                if (!obj.servers.main) obj.servers.main = {};
                Object.assign(obj.servers.main, applied);
            } else {
                Object.assign(obj, applied);
            }
            const backup = writeJsonFile(file, obj, hashOfText(beforeRaw), now);
            log(`[config] 已写入 ${file}（备份 ${backup}）`);
            return { ok: true, group, applied, backup, values: groupValues(group) };
        }

        const before = readSettingsText(paths.settings);
        const after = patchSettingsText(before, group, applied);
        const oldInsecure = readScalar(before, 'allow_insecure_coding');
        if (group === 'runtime' && applied.allow_insecure_coding === true && oldInsecure !== true && !confirmed) {
            throw new ConfigError(CONFIG_ERROR.CONFIRM_REQUIRED,
                'allow_insecure_coding 是"允许模型在本机写并执行代码（= 本机 root）"。开启它需要二次确认：'
                + '请在同一个请求体里加 "confirm": true 再提交一次。');
        }
        const backup = writeFileWithBackup({
            file: paths.settings,
            content: after,
            expectedHash: hashOfText(before),
            now,
        });
        try {
            await verifySettingsLoadable(paths.settings);
        } catch (e) {
            let currentRaw = null;
            try { currentRaw = readTextOrNull(paths.settings); } catch { currentRaw = null; }
            if (hashOfText(currentRaw) === hashOfText(after)) {
                try {
                    writeFileSync(paths.settings, before, 'utf8');
                    warn(`[config] settings.js 写后校验失败，已回滚到改动前内容（备份 ${backup}）：${e?.message ?? e}`);
                } catch (re) {
                    warn(`[config] 回滚失败！请用 ${backup} 手工恢复：${re?.message ?? re}`);
                }
            } else {
                warn(`[config] settings.js 写后校验失败，但**没有回滚**：当前内容已不是本次写入的结果`
                    + `（另一处刚刚改过它）。请用备份 ${backup} 核对。原因：${e?.message ?? e}`);
            }
            throw new ConfigError(CONFIG_ERROR.SETTINGS_INVALID, `settings.js 改写后无法加载：${e?.message ?? e}`);
        }
        log(`[config] 已写入 ${paths.settings}（备份 ${backup}）`);

        if (group === 'runtime' && applied.allow_insecure_coding === true && oldInsecure !== true) {
            warn('[config] ⚠ allow_insecure_coding 已从 false 改为 true —— '
                + '等于允许模型在本机写并执行代码（本机 root）。请确认这是你手动开启的。');
        }

        return { ok: true, group, applied, backup, values: groupValues(group) };
    }

    return {
        readConfig,
        updateConfigGroup,
    };
}

export default createLocalConfigImpl;
export { GROUP_META };