/** 远程 agent control 占位：远程 supervisor 协议尚未定义。 */

import { NotImplementedError } from '../../model/errors.js';

export function createRemoteAgentControlImpl(deps = {}) {
    return {
        start() { throw new NotImplementedError('agent-control/remote.start', `远程 agent control 未定义（${deps.mode ?? 'unknown'}）`); },
        stop() { throw new NotImplementedError('agent-control/remote.stop', `远程 agent control 未定义（${deps.mode ?? 'unknown'}）`); },
        restart() { throw new NotImplementedError('agent-control/remote.restart', `远程 agent control 未定义（${deps.mode ?? 'unknown'}）`); },
        destroy() { throw new NotImplementedError('agent-control/remote.destroy', `远程 agent control 未定义（${deps.mode ?? 'unknown'}）`); },
    };
}

export default createRemoteAgentControlImpl;
