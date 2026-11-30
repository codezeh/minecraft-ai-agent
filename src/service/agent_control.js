/** agent control 域的 service 门面。 */

import { defineService } from './registry.js';

export const AGENT_CONTROL_METHODS = Object.freeze(['start', 'stop', 'restart', 'destroy']);
export const agentControl = defineService('agent-control', AGENT_CONTROL_METHODS);

export default agentControl;
