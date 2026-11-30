/** config 的 remote 占位：共享配置的远程传输/鉴权/一致性协议尚未定义。 */

import { NotImplementedError } from '../../model/errors.js';

function why(method, deps) {
    return `config 远程形态尚未定义（${method}；形态：${deps?.mode ?? 'unknown'}）：`
        + '配置属于本机状态，远程读写必须先确定传输、鉴权和并发所有权';
}

export function createRemoteConfigImpl(deps) {
    return {
        readConfig() {
            throw new NotImplementedError('config/remote.readConfig', why('readConfig', deps));
        },
        updateConfigGroup() {
            throw new NotImplementedError('config/remote.updateConfigGroup', why('updateConfigGroup', deps));
        },
    };
}

export default createRemoteConfigImpl;