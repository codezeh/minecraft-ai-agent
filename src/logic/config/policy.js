/** server.properties 读取与身份策略合成；行为与旧 offline_identity_risk 保持一致。 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function readProperty(text, key) {
    const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=(.*)$`, 'm');
    const m = re.exec(String(text ?? ''));
    return m ? m[1].trim() : null;
}

export function serverPropertiesPath() {
    const override = process.env.MC_SERVER_PROPERTIES;
    if (typeof override === 'string' && override.trim()) return override.trim();
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.join(here, '..', '..', '..', 'data', 'server', 'server.properties');
}

export function readServerOnlineMode({ propsPath = serverPropertiesPath() } = {}) {
    try {
        if (!existsSync(propsPath)) return { onlineMode: null, propsPath, source: 'missing' };
        const text = readFileSync(propsPath, 'utf8');
        const raw = readProperty(text, 'online-mode');
        if (raw == null) return { onlineMode: null, propsPath, source: 'no-key' };
        return { onlineMode: String(raw).toLowerCase() !== 'false', propsPath, source: 'file' };
    } catch (e) {
        return { onlineMode: null, propsPath, source: 'error', detail: String(e?.message ?? e) };
    }
}

export function resolveIdentityPolicy({ onlineMode = null, offlineOwnerMode = 'session', sessionMinutes = 720 } = {}) {
    const mins = Number.isFinite(Number(sessionMinutes)) && Number(sessionMinutes) > 0 ? Number(sessionMinutes) : 720;
    if (onlineMode === true) {
        return {
            effective: 'persistent', uuidTrusted: true, sessionMinutes: 0,
            reason: 'online-mode=true：uuid 由正版验证签发、可信 ⇒ 绑定持久有效（不受 session 窗口限制）',
        };
    }
    const mode = String(offlineOwnerMode ?? 'session').toLowerCase() === 'deny' ? 'deny' : 'session';
    return {
        effective: mode === 'deny' ? 'deny' : 'session',
        uuidTrusted: false,
        sessionMinutes: mode === 'deny' ? 0 : mins,
        reason: onlineMode === false
            ? `online-mode=false：uuid 由名字派生、不可信 ⇒ ${mode === 'deny' ? '一律只聊天' : `仅 claim 后 ${mins} 分钟内授 owner`}`
            : `读不到 online-mode（按离线处理）：${mode === 'deny' ? '一律只聊天' : `仅 claim 后 ${mins} 分钟内授 owner`}`,
    };
}