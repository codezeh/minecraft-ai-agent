/** config 文件原语：哈希、CAS、备份和原子替换。 */

import {
    copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { ConfigError, CONFIG_ERROR } from '../../model/config_error.js';

let backupSeq = 0;

export function hashOfText(text) {
    if (text === null || text === undefined) return null;
    return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function readTextOrNull(file) {
    try {
        return readFileSync(file, 'utf8');
    } catch (e) {
        if (e?.code === 'ENOENT') return null;
        throw e;
    }
}

export function stamp(now = Date.now) {
    const raw = now();
    const d = raw instanceof Date ? raw : new Date(raw);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    backupSeq = (backupSeq + 1) % 1000;
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
        + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`
        + `-${p(backupSeq, 3)}`;
}

/**
 * 先做写前 CAS，再备份，再用临时文件 + rename 原子替换。
 * `expectedHash === undefined` 表示不启用 CAS；`null` 表示期待文件不存在。
 */
export function writeFileWithBackup({
    file, content, expectedHash, now = Date.now, log = () => {},
}) {
    void log;
    if (expectedHash !== undefined) {
        let current;
        try {
            current = readTextOrNull(file);
        } catch (e) {
            throw new ConfigError(CONFIG_ERROR.WRITE_FAILED, `写前无法读取 ${file}：${e.message}`);
        }
        const currentHash = hashOfText(current);
        if (currentHash !== expectedHash) {
            throw new ConfigError(CONFIG_ERROR.CONFLICT,
                `${file} 在你读取之后已被另一处修改（写前一致性校验失败），已放弃本次写入。请重新读取配置后再改一次。`);
        }
    }
    const bak = `${file}.bak-${stamp(now)}`;
    try {
        if (existsSync(file)) copyFileSync(file, bak);
    } catch (e) {
        throw new ConfigError(CONFIG_ERROR.WRITE_FAILED, `备份 ${bak} 失败，已放弃写入：${e.message}`);
    }
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    try {
        const dir = dirname(file);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(tmp, content, 'utf8');
        renameSync(tmp, file);
    } catch (e) {
        try { if (existsSync(tmp)) writeFileSync(tmp, ''); } catch { /* ignore */ }
        throw new ConfigError(CONFIG_ERROR.WRITE_FAILED, `写入 ${file} 失败：${e.message}`);
    }
    return bak;
}

export function fileMtime(file) {
    try { return statSync(file).mtimeMs; } catch { return null; }
}