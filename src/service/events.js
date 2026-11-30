/** event-log 域 service 门面（面板只读查询）。 */

import { defineService } from './registry.js';

export const EVENT_METHODS = Object.freeze(['since', 'stats']);

export const events = defineService('events', EVENT_METHODS);

export default events;