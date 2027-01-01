import rootSettings from '../../settings.js';

/** 启动器、开发代理与健康检查共用管理端口解析规则。 */
export function resolveMindserverPort(env = process.env, basePort = rootSettings.mindserver_port) {
    let jsonPort;
    try { jsonPort = JSON.parse(env.SETTINGS_JSON || '{}')?.mindserver_port; }
    catch { /* 主入口负责报告无效的 SETTINGS_JSON，其余入口保留默认值。 */ }
    const override = String(env.MINDSERVER_PORT ?? '').trim();
    const raw = override || (jsonPort ?? basePort);
    const port = Number(raw);
    const validType = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw.trim()));
    if (!validType || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new RangeError('mindserver 端口必须是 1 到 65535 的整数，请检查 MINDSERVER_PORT 和 settings.js');
    }
    return port;
}

export function mindserverUrl(env = process.env) {
    return `http://127.0.0.1:${resolveMindserverPort(env)}`;
}
