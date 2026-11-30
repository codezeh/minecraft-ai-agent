/**
 * 兼容入口：配置实现已迁到 `src/logic/config/`。
 *
 * 这里只保留旧导入路径的 re-export，避免历史调用点和测试断链；
 * 新的 controller/service 一律走 `src/service/config.js`。
 */

import { createLocalConfigImpl, CONFIG_PATHS, GROUP_META } from '../logic/config/local.js';
import { fileMtime } from '../logic/config/io.js';
import { ConfigError, CONFIG_ERROR } from '../model/config_error.js';

const legacy = createLocalConfigImpl();

export { CONFIG_PATHS, GROUP_META, ConfigError, CONFIG_ERROR };
export const readConfig = legacy.readConfig;
export const updateConfigGroup = legacy.updateConfigGroup;
export { fileMtime };