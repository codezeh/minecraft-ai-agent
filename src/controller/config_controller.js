/** config HTTP controller：协议信封与状态码适配，不直接读写配置文件。 */

import { CONFIG_GROUPS } from '../api/config.js';
import { config } from '../service/config.js';
import { CONFIG_ERROR } from '../model/config_error.js';

const STATUS_OF = Object.freeze({
    [CONFIG_ERROR.BAD_GROUP]: 404,
    [CONFIG_ERROR.BAD_VALUE]: 400,
    [CONFIG_ERROR.UNKNOWN_KEY]: 400,
    [CONFIG_ERROR.BAD_JSON]: 500,
    [CONFIG_ERROR.WRITE_FAILED]: 500,
    [CONFIG_ERROR.SETTINGS_INVALID]: 500,
    [CONFIG_ERROR.CONFLICT]: 409,
    [CONFIG_ERROR.CONFIRM_REQUIRED]: 409,
});

function failure(error, logger) {
    const code = error?.code;
    if (code && Object.prototype.hasOwnProperty.call(STATUS_OF, code)) {
        return {
            status: STATUS_OF[code],
            body: { error: code, message: String(error.message || code) },
        };
    }
    logger.error('[config] 未预期错误：', error?.stack ?? error?.message ?? error);
    return { status: 500, body: { error: 'CONFIG_INTERNAL' } };
}

export function handleReadConfig({
    getAgents = () => [],
    profiles = undefined,
    profileFiles = undefined,
    logger = console,
} = {}) {
    try {
        return {
            status: 200,
            body: config.readConfig({ getAgents, profiles, profileFiles }),
        };
    } catch (error) {
        return failure(error, logger);
    }
}

export async function handleUpdateConfig({
    group: rawGroup,
    body,
    logger = console,
} = {}) {
    const group = String(rawGroup || '');
    if (!CONFIG_GROUPS.includes(group)) {
        return {
            status: 404,
            body: {
                error: CONFIG_ERROR.BAD_GROUP,
                message: `未知配置组：${group}（只有 ${CONFIG_GROUPS.join(' / ')}）`,
            },
        };
    }

    const patch = (body && typeof body === 'object' && !Array.isArray(body))
        ? { ...body }
        : body;
    let confirm = false;
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
        confirm = patch.confirm === true;
        delete patch.confirm;
    }

    try {
        const result = await config.updateConfigGroup(group, patch, {
            log: logger.log ?? console.log,
            warn: logger.warn ?? console.warn,
            confirm,
        });
        return {
            status: 200,
            body: {
                ok: true,
                group: result.group,
                applied: result.applied,
                backup: result.backup,
                values: result.values,
            },
        };
    } catch (error) {
        return failure(error, logger);
    }
}

export default { handleReadConfig, handleUpdateConfig };