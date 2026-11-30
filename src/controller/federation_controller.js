/**
 * federation 域的 **controller**（协议适配层）。
 *
 * 本文件只注册事件、做参数归一、面板闸门、限流和 ack 回传。
 *
 * 本轮边界：
 *   - 只读查询（grant-list / card-list / relations-since / federation-status /
 *     events:since / events:stats）优先走 service + logic；
 *   - 写事件（grant-issue / grant-revoke / card-accept / relations-push）继续调用
 *     mindserver 注入的旧接口，保持当前回执、错误码、token 和 TOFU 行为不变；
 *   - 不在这里做凭证脱敏、数据库访问、签名或状态机。
 *
 * 为什么读路径有 legacy fallback：当前 composition root 尚未注入 service，
 * 在 captain 完成装配前不能让现有面板失去查询能力。`federationService` /
 * `eventsService` 一旦注册或显式注入，就会优先使用新 service。
 */

import { federation as federationFacade } from '../service/federation.js';
import { events as eventsFacade } from '../service/events.js';

/** 只接受已注册的 facade，或测试/装配点显式注入的普通实现对象。 */
function serviceReady(service, method) {
    if (!service || typeof service[method] !== 'function') return false;
    if (typeof service.__isRegistered !== 'function') return true;
    return service.__isRegistered() === true;
}

function pickService(injected, facade, method, legacy) {
    for (const candidate of [injected, facade]) {
        if (serviceReady(candidate, method)) {
            return (...args) => candidate[method](...args);
        }
    }
    return legacy;
}

export function registerFederationController(socket, deps) {
    const {
        federationAcceptCard: legacyFederationAcceptCard,
        federationIssueGrant: legacyFederationIssueGrant,
        federationRevokeGrant: legacyFederationRevokeGrant,
        federationRelationsPush: legacyFederationRelationsPush,
        federationListCards: legacyFederationListCards,
        federationListGrants: legacyFederationListGrants,
        federationRelationsSince: legacyFederationRelationsSince,
        federationStatus: legacyFederationStatus,
        normalizeEmitArgs, readEventsSince: legacyReadEventsSince, readEventsStats: legacyReadEventsStats,
        requirePanel, safeFederationCall, sourceIpOf, takeToken,
        federationService: injectedFederationService = null,
        eventsService: injectedEventsService = null,
    } = deps;

    // 写路径也通过 service；logic 当前只委托 legacy，密码学/SQL/TOFU 行为不变。
    const federationIssueGrant = pickService(
        injectedFederationService, federationFacade, 'issueGrant', legacyFederationIssueGrant,
    );
    const federationRevokeGrant = pickService(
        injectedFederationService, federationFacade, 'revokeGrant', legacyFederationRevokeGrant,
    );
    const federationAcceptCard = pickService(
        injectedFederationService, federationFacade, 'acceptCard', legacyFederationAcceptCard,
    );
    const federationRelationsPush = pickService(
        injectedFederationService, federationFacade, 'pushRelations', legacyFederationRelationsPush,
    );

    // 读路径优先 service；未装配时保持旧注入接口（不能出现面板查询空转）。
    const federationListGrants = pickService(
        injectedFederationService, federationFacade, 'listGrants', legacyFederationListGrants,
    );
    const federationListCards = pickService(
        injectedFederationService, federationFacade, 'listCards', legacyFederationListCards,
    );
    const federationRelationsSince = pickService(
        injectedFederationService, federationFacade, 'relationsSince', legacyFederationRelationsSince,
    );
    const federationStatus = pickService(
        injectedFederationService, federationFacade, 'status', legacyFederationStatus,
    );
    const readEventsSince = pickService(
        injectedEventsService, eventsFacade, 'since', legacyReadEventsSince,
    );
    const readEventsStats = pickService(
        injectedEventsService, eventsFacade, 'stats', legacyReadEventsStats,
    );

    // ---- 阶段 4 联邦（t1 接线）：访问凭证 / 名片 / 关系增量 / 只读视图 ----
    //
    // 全部 requirePanel：这些动作会签出能进服的凭证、钉住对端公钥（TOFU），属管理面。
    // 每个事件独立限流桶（label = 事件名）：不给“一个桶刷全表”的机会。
    // 统一走 safeFederationCall：实现抛错翻成 reason:'internal'，不许把异常抛进 socket.io 回调。
    const fedCtx = () => ({ sourceIp: sourceIpOf(socket) });
    const fedOn = (event, capacity, run) => {
        socket.on(event, (...raw) => {
            // 面板可能用 emit(ev, cb)（payload 是函数）或 emit(ev, payload, cb) —— 归一后再判
            const { payload, callback } = normalizeEmitArgs(raw[0], raw[1]);
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!requirePanel(event, cb)) return;
            if (!takeToken(socket, event, capacity, 60000)) {
                cb({ ok: false, reason: 'rate_limited' });
                return;
            }
            cb(safeFederationCall(event, () => run(payload, fedCtx())));
        });
    };

    // 写事件：保持旧注入实现；本轮不把密码学/SQL/TOFU 搬进 controller。
    fedOn('federation:grant-issue', 5, federationIssueGrant);
    fedOn('federation:grant-revoke', 10, federationRevokeGrant);
    fedOn('federation:card-accept', 10, federationAcceptCard);
    fedOn('federation:relations-push', 20, federationRelationsPush);

    // 只读事件：service 已装配时走 service，否则保持旧注入接口。
    fedOn('federation:grant-list', 20, federationListGrants);
    fedOn('federation:card-list', 20, federationListCards);
    fedOn('federation:relations-since', 30, federationRelationsSince);
    fedOn('federation-status', 30, federationStatus);
    fedOn('events:since', 30, readEventsSince);
    fedOn('events:stats', 20, readEventsStats);
}
