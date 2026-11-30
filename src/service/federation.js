/** federation 域 service 门面。 */

import { defineService } from './registry.js';

/**
 * 方法清单 = 跨层契约。
 * 写方法目前只是 logic 壳对旧注入接口的委托；读方法走只读查询逻辑。
 */
export const FEDERATION_METHODS = Object.freeze([
    'issueGrant',
    'revokeGrant',
    'listGrants',
    'acceptCard',
    'listCards',
    'relationsSince',
    'pushRelations',
    'status',
]);

export const federation = defineService('federation', FEDERATION_METHODS);

export default federation;