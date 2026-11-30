/** config 域 service 门面。 */

import { defineService } from './registry.js';

/** 方法名与旧 config_center 入口保持一一对应。 */
export const CONFIG_METHODS = Object.freeze(['readConfig', 'updateConfigGroup']);
export const config = defineService('config', CONFIG_METHODS);

export default config;