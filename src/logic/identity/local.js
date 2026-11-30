/**
 * identity 本地读路径实现。
 *
 * 文件读写原语由 composition root 注入，避免 logic 反向依赖历史 mindcraft 目录。
 * 本文件目前只承接 identity-status；绑定/解绑/恢复仍保留旧 controller，
 * 后续按 W3 任务逐个迁移。
 */

export function createLocalIdentityImpl(deps = {}) {
    const {
        readStore, codesFileOf, identityFileOf, previewStatus,
        readPeopleStore, peopleFileOf, previewPeople, previewRecoveries, personForAvatar,
        readServerOnlineMode, resolveIdentityPolicy, rootSettings, warn = () => {},
    } = deps;

    return {
        status({ agentName }) {
            const name = String(agentName ?? '');
            const codeRead = readStore(codesFileOf(name));
            const idRead = readStore(identityFileOf(name));
            const st = previewStatus(codeRead.store);
            const bindings = previewStatus(idRead.store).bindings;

            let mode = null;
            let modeError = null;
            try {
                const online = readServerOnlineMode();
                const cfg = (rootSettings?.identity_binding && typeof rootSettings.identity_binding === 'object')
                    ? rootSettings.identity_binding : {};
                const policy = resolveIdentityPolicy({
                    onlineMode: online.onlineMode,
                    offlineOwnerMode: cfg.offline_owner_mode,
                    sessionMinutes: cfg.offline_session_minutes,
                });
                mode = {
                    onlineMode: online.onlineMode,
                    source: online.source,
                    effective: policy.effective,
                    uuidTrusted: policy.uuidTrusted,
                    sessionMinutes: policy.sessionMinutes,
                    reason: policy.reason,
                };
            } catch (e) {
                modeError = String(e?.message ?? e).slice(0, 160);
                warn(`[mindserver] identity-status：读身份策略失败（面板会显示 unknown）：${modeError}`);
            }

            const peopleRead = readPeopleStore(peopleFileOf());
            const peoplePreview = previewPeople(peopleRead.store);
            const current = personForAvatar(peopleRead.store, name);

            return {
                ok: true,
                agent: name,
                mode,
                modeError,
                corrupt: idRead.corrupt === true,
                backup: idRead.backup ?? null,
                codesCorrupt: codeRead.corrupt === true,
                codesBackup: codeRead.backup ?? null,
                pendingCodes: (st.codes ?? []).map((c) => ({ expiresAt: c.expiresAt, sessionId: c.sessionId })),
                bindings,
                people: peoplePreview.people,
                peopleTotal: peoplePreview.total,
                peopleCorrupt: peopleRead.corrupt === true,
                peopleBackup: peopleRead.backup ?? null,
                recoveries: previewRecoveries(peopleRead.store),
                thisBotPerson: current
                    ? { id: current.person.id, name: current.person.name, state: current.person.state }
                    : null,
            };
        },
    };
}

export default createLocalIdentityImpl;
