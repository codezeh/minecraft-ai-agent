/**
 * 测试用 in-process identity RPC。
 *
 * 命令层单元测试只需要验证“agent 不直接写文件 + 话术映射”；这里把同一套
 * identity service 挂成 RPC，避免测试重新实现业务。生产路径走 mindserver socket。
 */
import * as identityStore from '../../src/mindcraft/identity_store.js';
import * as peopleStore from '../../src/mindcraft/people_store.js';
import * as offline from '../../src/mindcraft/offline_identity_risk.js';
import * as identityAuthority from '../../src/mindcraft/identity_authority.js';
import { createLocalIdentityImpl } from '../../src/logic/identity/local.js';

export function createLocalIdentityRpc(agentName = null) {
    const impl = createLocalIdentityImpl({
        ...identityStore,
        ...peopleStore,
        ...identityAuthority,
        readServerOnlineMode: offline.readServerOnlineMode,
        resolveIdentityPolicy: offline.resolveIdentityPolicy,
        rootSettings: { identity_binding: { offline_owner_mode: 'session', offline_session_minutes: 60 } },
        recordIdentityEvent: () => {},
        log: () => {},
        warn: () => {},
    });
    return {
        impl,
        claimIdentity: (payload) => impl.claim(agentName == null ? payload : { ...payload, agentName }),
        recoverIdentity: (payload) => impl.recover(agentName == null ? payload : { ...payload, agentName }),
        recordInvite: (payload) => impl.recordInvite(agentName == null ? payload : { ...payload, agentName }),
        recordRevoke: (payload) => impl.recordRevoke(agentName == null ? payload : { ...payload, agentName }),
    };
}

export default createLocalIdentityRpc;
