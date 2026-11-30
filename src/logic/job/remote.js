/** panel job 的 remote 占位：远程作业协议尚未定义，调用即抛。 */

import { NotImplementedError } from '../../model/errors.js';

function why(method, deps) {
    return `panel job 远程协议尚未定义（${method}；形态：${deps?.mode ?? 'unknown'}）：需要先定远程 agent 通道、鉴权和超时语义`;
}

export function createRemoteJobImpl(deps) {
    return {
        listJobs() { throw new NotImplementedError('job/remote.listJobs', why('listJobs', deps)); },
        stopJob() { throw new NotImplementedError('job/remote.stopJob', why('stopJob', deps)); },
        retryJob() { throw new NotImplementedError('job/remote.retryJob', why('retryJob', deps)); },
        publishState() { throw new NotImplementedError('job/remote.publishState', why('publishState', deps)); },
    };
}

export default createRemoteJobImpl;
