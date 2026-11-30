/** identity 域 service 门面。 */

import { defineService } from './registry.js';

export const IDENTITY_METHODS = Object.freeze(['status']);
export const identity = defineService('identity', IDENTITY_METHODS);

export default identity;
