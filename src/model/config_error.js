/**
 * config 域稳定错误码与错误类型。
 *
 * 这里的 code 是 HTTP wire 契约的一部分，controller 只按 code 映射状态码；
 * 不要把 message 用于判断错误类型。
 */

import { LayerError } from './errors.js';

export const CONFIG_ERROR = Object.freeze({
    BAD_GROUP: 'CONFIG_BAD_GROUP',
    BAD_VALUE: 'CONFIG_BAD_VALUE',
    BAD_JSON: 'CONFIG_BAD_JSON',
    WRITE_FAILED: 'CONFIG_WRITE_FAILED',
    SETTINGS_INVALID: 'CONFIG_SETTINGS_INVALID',
    UNKNOWN_KEY: 'CONFIG_UNKNOWN_KEY',
    CONFLICT: 'CONFIG_CONFLICT',
    CONFIRM_REQUIRED: 'CONFIG_CONFIRM_REQUIRED',
});

export class ConfigError extends LayerError {
    constructor(code, message) {
        super(message || code, code);
        this.name = 'ConfigError';
    }
}