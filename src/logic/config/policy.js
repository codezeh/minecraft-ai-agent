import { parseProperties, serverPropertiesPath, loadServerPropertiesFrom } from '../../dao/server_properties.js';
export { serverPropertiesPath };

export function readProperty(text, key) {
    return parseProperties(text)[key] ?? null;
}

export function readServerOnlineMode({ propsPath = serverPropertiesPath() } = {}) {
    const result = loadServerPropertiesFrom(propsPath);
    if (!result.ok) return { onlineMode: null, propsPath, source: result.missing ? 'missing' : 'error' };
    const raw = result.values['online-mode'];
    if (raw === undefined) return { onlineMode: null, propsPath, source: 'no-key' };
    return { onlineMode: String(raw).toLowerCase() === 'true', propsPath, source: 'file' };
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