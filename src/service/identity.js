/** identity 域 service 门面。 */

import { defineService } from './registry.js';

export const IDENTITY_METHODS = Object.freeze([
    'status',
    'issueBindingCode',
    'bindPlayer',
    'unbind',
    'issueRecoveryCode',
    'revokeRecoveryCodes',
    'relinkAvatar',
    'revokeSessionCodes',
    'claim',
    'recover',
    'recordInvite',
    'recordRevoke',
]);
export const identity = defineService('identity', IDENTITY_METHODS);

export default identity;