/** identity 域的 remote 占位：尚未定义远端身份协议，调用即明确失败。 */

import { NotImplementedError } from '../../model/errors.js';

function why(method, deps) {
    return `identity 远程协议尚未定义（${method}；形态：${deps?.mode ?? 'unknown'}）：需要先定远端身份存储、鉴权与单一写者语义`;
}

export function createRemoteIdentityImpl(deps) {
    return {
        status() { throw new NotImplementedError('identity/remote.status', why('status', deps)); },
        issueBindingCode() { throw new NotImplementedError('identity/remote.issueBindingCode', why('issueBindingCode', deps)); },
        bindPlayer() { throw new NotImplementedError('identity/remote.bindPlayer', why('bindPlayer', deps)); },
        unbind() { throw new NotImplementedError('identity/remote.unbind', why('unbind', deps)); },
        issueRecoveryCode() { throw new NotImplementedError('identity/remote.issueRecoveryCode', why('issueRecoveryCode', deps)); },
        revokeRecoveryCodes() { throw new NotImplementedError('identity/remote.revokeRecoveryCodes', why('revokeRecoveryCodes', deps)); },
        relinkAvatar() { throw new NotImplementedError('identity/remote.relinkAvatar', why('relinkAvatar', deps)); },
        revokeSessionCodes() { throw new NotImplementedError('identity/remote.revokeSessionCodes', why('revokeSessionCodes', deps)); },
        claim() { throw new NotImplementedError('identity/remote.claim', why('claim', deps)); },
        recover() { throw new NotImplementedError('identity/remote.recover', why('recover', deps)); },
        recordInvite() { throw new NotImplementedError('identity/remote.recordInvite', why('recordInvite', deps)); },
        recordRevoke() { throw new NotImplementedError('identity/remote.recordRevoke', why('recordRevoke', deps)); },
    };
}

export default createRemoteIdentityImpl;