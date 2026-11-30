/**
 * identity 本地实现。
 *
 * 存储原语既可由自测直接注入，也可由 composition root 通过 identity/runtime 晚绑定。
 * 目前承接面板的 status / 绑定码 / 直接绑定 / 解绑 / 恢复码 / 改挂，以及断线清码；
 * agent 游戏内命令的 claim/recover 也通过 service 执行，agent 不再直接写身份文件。
 */

import { getIdentityRuntime } from './runtime.js';

function resolveDeps(deps) {
    if (deps && typeof deps.readStore === 'function') return deps;
    return getIdentityRuntime();
}

function reasonOf(error) {
    return String(error?.message ?? error);
}

/** 人表里的名字匹配（含别名、大小写不敏感），与旧游戏内 claim 口径一致。 */
function personNameMatches(person, name) {
    const key = String(name ?? '').trim().toLowerCase();
    if (!person || !key) return false;
    if (String(person.name ?? '').toLowerCase() === key) return true;
    return (person.aliases ?? []).some((a) => String(a ?? '').toLowerCase() === key);
}
/** 与旧 mindserver 同语义：真文件锁 + rev，失败重试和写后复核都保留。 */
function mutateStoreFile(d, file, mutate, { attempts = 4, what = '身份存储', verify = null } = {}) {
    if (typeof mutate !== 'function') return { ok: false, reason: 'no-mutator', result: null };
    for (let i = 1; i <= attempts; i += 1) {
        const out = d.mutateStore(file, (store) => mutate(store), { attempts: 1 });
        if (!out.ok) {
            const reason = String(out.reason ?? '');
            if (reason === 'conflict' || reason.startsWith('lock')) continue;
            return { ok: false, reason: out.reason, result: null };
        }
        if (out.skipped) return { ok: true, skipped: true, result: null };
        if (typeof verify !== 'function') return { ok: true, result: out.result, attempts: i };
        let landed = false;
        try { landed = verify(d.readStore(file).store, out.result) === true; } catch { landed = false; }
        if (landed) return { ok: true, result: out.result, attempts: i };
        (d.warn ?? (() => {}))(`[mindserver] ${what} 写后复核未通过（第 ${i}/${attempts} 次），重读重算`);
    }
    return { ok: false, reason: 'conflict', result: null };
}

export function createLocalIdentityImpl(deps = null) {
    const runtime = () => resolveDeps(deps);

    return {
        status({ agentName }) {
            const {
                readStore, codesFileOf, identityFileOf, previewStatus,
                readPeopleStore, peopleFileOf, previewPeople, previewRecoveries, personForAvatar,
                readServerOnlineMode, resolveIdentityPolicy, rootSettings, warn = () => {},
            } = runtime();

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

        issueBindingCode({ agentName, sessionId = null }, context = {}) {
            const d = runtime();
            const { recordIdentityEvent = () => {}, log = () => {} } = d;
            const name = String(agentName ?? '');
            try {
                const code = d.makeCode();
                const ttlMs = d.DEFAULT_CODE_TTL_MS;
                const added = mutateStoreFile(d, d.codesFileOf(name), (store) => {
                    const r = d.addCode(store, { code, agent: name, sessionId, ttlMs });
                    return { store: r.store, result: r.record };
                }, {
                    what: `${name} 的绑定码表`,
                    verify: (store) => store.codes.some((c) => c.code === code),
                });
                if (!added.ok) return { ok: false, reason: `写码失败：${added.reason}` };
                log(`[mindserver] 为 ${name} 生成身份绑定码（5 分钟有效，单次使用，会话 ${sessionId ?? '-'}）`);
                recordIdentityEvent('identity.invite',
                    { person: null, avatar: name, by: 'panel' },
                    { avatarId: name, sourceIp: context.sourceIp ?? null });
                return { ok: true, agent: name, code, expiresAt: added.result.expiresAt, ttlMs };
            } catch (e) {
                return { ok: false, reason: reasonOf(e) };
            }
        },

        bindPlayer({ agentName, playerName, uuid = null, level = 'owner' }, context = {}) {
            const d = runtime();
            const { recordIdentityEvent = () => {}, log = () => {} } = d;
            const name = String(agentName ?? '');
            const cleanName = typeof playerName === 'string' ? playerName.trim() : '';
            const cleanUuid = typeof uuid === 'string' && uuid ? uuid : null;
            const cleanLevel = typeof level === 'string' && level ? level : 'owner';
            if (!cleanName) return { ok: false, reason: 'name_required' };
            try {
                const linked = d.mutatePeople((store) => {
                    const ens = d.ensurePerson(store, { name: cleanName });
                    const person = ens.result.person;
                    if (person.state === d.PERSON_STATE.REVOKED) {
                        return { store, result: { ok: false, reason: 'person-revoked', name: person.name } };
                    }
                    const link = d.linkAvatar(ens.store, { avatarName: name, personId: person.id });
                    if (!link.result.ok) return { store: ens.store, result: { ok: false, reason: link.result.reason } };
                    return { store: ens.store, result: { ok: true, person } };
                });
                if (!linked.ok || linked.result?.ok === false) {
                    return { ok: false, reason: linked.result?.reason ?? linked.reason ?? 'people-write-failed' };
                }
                const idPath = d.identityFileOf(name);
                const idRead = d.readStore(idPath);
                const bound = d.bindFromCode(idRead.store, { code: null, uuid: cleanUuid, name: cleanName, level: cleanLevel });
                const idWrite = d.writeStore(idPath, bound.store);
                if (!idWrite.ok) return { ok: false, reason: `写绑定表失败：${idWrite.reason}` };
                log(`[mindserver] 面板把玩家 ${cleanName} 绑为 ${name} 的 ${cleanLevel}`
                    + `（${cleanUuid ? `uuid=${cleanUuid}` : '无 uuid，仅按名字'}）`);
                recordIdentityEvent('identity.bind.player',
                    { person: linked.result?.person?.id ?? null, avatar: name, by: 'panel' },
                    { avatarId: name, sourceIp: context.sourceIp ?? null });
                return { ok: true, agent: name, name: cleanName, level: cleanLevel, weak: bound.binding?.weak === true };
            } catch (e) {
                return { ok: false, reason: reasonOf(e) };
            }
        },

        unbind({ agentName, uuid = null, name: playerName = null }, context = {}) {
            const d = runtime();
            const { recordIdentityEvent = () => {}, log = () => {} } = d;
            const name = String(agentName ?? '');
            const person = typeof playerName === 'string' ? playerName : null;
            if (!uuid && !person) return { ok: false, reason: 'need_uuid_or_name' };
            try {
                const out = mutateStoreFile(d, d.identityFileOf(name), (store) => {
                    const r = d.revokeBinding(store, { uuid, name: person });
                    return { store: r.store, result: r.removed };
                }, { what: `${name} 的身份表` });
                if (!out.ok) return { ok: false, reason: `写绑定表失败：${out.reason}` };
                log(`[mindserver] 已解绑 ${name} 的玩家 ${person ?? uuid}（移除 ${out.result} 条）`);
                recordIdentityEvent('identity.revoke',
                    { person, avatar: name, by: 'panel', removed: out.result },
                    { avatarId: name, sourceIp: context.sourceIp ?? null });
                return { ok: true, agent: name, removed: out.result };
            } catch (e) {
                return { ok: false, reason: reasonOf(e) };
            }
        },

        issueRecoveryCode({ personId }, context = {}) {
            const d = runtime();
            const { recordIdentityEvent = () => {}, log = () => {} } = d;
            const pid = String(personId ?? '').trim();
            if (!pid) return { ok: false, reason: 'need_person_id' };
            try {
                const code = d.makeRecoveryCode();
                let why = null;
                const out = d.mutatePeople((store) => {
                    const r = d.addRecoveryCode(store, {
                        personId: pid, code, ttlMs: d.DEFAULT_RECOVERY_TTL_MS, createdBy: 'panel',
                    });
                    if (!r.result.ok) { why = r.result.reason; return null; }
                    return { store: r.store, result: r.result.record };
                });
                if (!out.ok) return { ok: false, reason: `写人表失败：${out.reason}` };
                if (out.skipped) return { ok: false, reason: why ?? 'unknown' };
                log(`[mindserver] 为人 ${pid} 生成恢复码（一次性，${d.DEFAULT_RECOVERY_TTL_MS / 60000} 分钟有效）`);
                recordIdentityEvent('identity.recover',
                    { person: pid, avatar: null, by: 'panel' },
                    { sourceIp: context.sourceIp ?? null });
                return { ok: true, personId: pid, code, expiresAt: out.result.expires_at, ttlMs: d.DEFAULT_RECOVERY_TTL_MS };
            } catch (e) {
                return { ok: false, reason: reasonOf(e) };
            }
        },

        revokeRecoveryCodes({ personId }, context = {}) {
            const d = runtime();
            const { recordIdentityEvent = () => {}, log = () => {} } = d;
            const pid = String(personId ?? '').trim();
            if (!pid) return { ok: false, reason: 'need_person_id' };
            try {
                const out = d.mutatePeople((store) => {
                    const r = d.revokeRecoveryCodes(store, { personId: pid });
                    if (!r.result.removed) return null;
                    return { store: r.store, result: r.result.removed };
                });
                if (!out.ok) return { ok: false, reason: `写人表失败：${out.reason}` };
                recordIdentityEvent('identity.revoke',
                    { person: pid, avatar: null, by: 'panel', scope: 'recovery-code', removed: out.result ?? 0 },
                    { sourceIp: context.sourceIp ?? null });
                return { ok: true, personId: pid, removed: out.result ?? 0 };
            } catch (e) {
                return { ok: false, reason: reasonOf(e) };
            }
        },

        relinkAvatar({ agentName, personId }, context = {}) {
            const d = runtime();
            const { recordIdentityEvent = () => {}, log = () => {} } = d;
            const name = String(agentName ?? '');
            const pid = String(personId ?? '').trim();
            if (!pid) return { ok: false, reason: 'need_person_id' };
            try {
                let why = null;
                const out = d.mutatePeople((store) => {
                    const person = (store.people ?? []).find((p) => p.id === pid);
                    if (!person) { why = 'no-person'; return null; }
                    if (person.state === d.PERSON_STATE.REVOKED) { why = 'person-revoked'; return null; }
                    const retired = d.retireAvatar(store, { avatarName: name }).result.retired;
                    const link = d.linkAvatar(store, { avatarName: name, personId: pid });
                    if (!link.result.ok) { why = link.result.reason; return null; }
                    return { store, result: { retired, person: person.name } };
                });
                if (!out.ok) return { ok: false, reason: `写人表失败：${out.reason}` };
                if (out.skipped) return { ok: false, reason: why ?? 'unknown' };
                log(`[mindserver] 把 ${name} 改挂到人 ${out.result.person}（退役旧记录 ${out.result.retired} 条）`);
                recordIdentityEvent('identity.relink',
                    { person: out.result.person, avatar: name, by: 'panel', retired: out.result.retired },
                    { avatarId: name, sourceIp: context.sourceIp ?? null });
                return { ok: true, agent: name, person: out.result.person, retired: out.result.retired };
            } catch (e) {
                return { ok: false, reason: reasonOf(e) };
            }
        },

        /**
         * 游戏内 !claim 的唯一写路径。agent 只上报聊天发言人，不直接读写身份文件。
         * 返回结构化 domain result，玩家话术由 agent 命令层组装。
         */
        claim({ agentName, code, playerName, uuid = null }) {
            const d = runtime();
            const name = String(agentName ?? '');
            const whoName = typeof playerName === 'string' ? playerName.trim() : '';
            const whoUuid = typeof uuid === 'string' && uuid ? uuid : null;
            const raw = String(code ?? '').trim();
            if (!whoName) return { ok: false, reason: 'no-agent' };
            if (!raw) return { ok: false, reason: 'need-code' };
            try {
                const ownedNow = d.personForAvatar(d.readPeopleStore(d.peopleFileOf()).store, name);
                if (ownedNow && !personNameMatches(ownedNow.person, whoName)) {
                    return { ok: false, reason: 'avatar-taken', ownerName: ownedNow.person.name };
                }

                const consumed = d.consumeCodeAtomic(d.codesFileOf(name), raw);
                if (!consumed.ok) {
                    const why = String(consumed.reason ?? '');
                    if (why === 'no-codes' || why === 'missing') {
                        let diagnostic = null;
                        try {
                            const diag = d.readStore(d.codesFileOf(name));
                            diagnostic = diag.ok === true ? null : String(diag.reason ?? 'unknown');
                        } catch (e) {
                            diagnostic = reasonOf(e);
                        }
                        return { ok: false, reason: 'no-codes', diagnostic };
                    }
                    if (why === 'conflict' || why === 'lock-timeout' || why.startsWith('lock')) {
                        return { ok: false, reason: 'lock-busy', detail: why };
                    }
                    if (why === 'invalid' || why === 'empty') return { ok: false, reason: 'invalid' };
                    return { ok: false, reason: 'code-write-failed', detail: why || 'unknown' };
                }

                const linked = d.mutatePeople((store) => {
                    const ens = d.ensurePerson(store, { name: whoName });
                    const person = ens.result.person;
                    if (person.state === d.PERSON_STATE.REVOKED) {
                        return { store, result: { ok: false, reason: 'person-revoked', name: person.name } };
                    }
                    const link = d.linkAvatar(ens.store, { avatarName: name, personId: person.id });
                    if (!link.result.ok) return { store: ens.store, result: { ok: false, reason: link.result.reason } };
                    return { store: ens.store, result: { ok: true, person } };
                });
                if (!linked.ok) {
                    return { ok: false, reason: 'people-write-failed', detail: linked.reason, consumed: true };
                }
                if (linked.result?.ok === false) {
                    return {
                        ok: false,
                        reason: linked.result.reason ?? 'people-write-failed',
                        ownerName: linked.result.name ?? null,
                        consumed: true,
                    };
                }

                const idOut = mutateStoreFile(d, d.identityFileOf(name), (store) => {
                    const bound = d.bindFromCode(store, {
                        code: consumed.record,
                        uuid: whoUuid,
                        name: whoName,
                        level: d.BOUND_LEVEL,
                    });
                    return { store: bound.store, result: bound.binding };
                }, { what: `${name} 的身份表` });
                if (!idOut.ok) {
                    return {
                        ok: false,
                        reason: 'identity-write-failed',
                        detail: idOut.reason,
                        consumed: true,
                        person: linked.result?.person ?? null,
                        level: d.BOUND_LEVEL,
                    };
                }

                d.recordClaim?.({ uuid: whoUuid, name: whoName });
                const binding = idOut.result;
                const weak = typeof d.isWeakBinding === 'function' ? d.isWeakBinding(binding) === true : false;
                (d.log ?? (() => {}))(`[identity] ${whoName} 已绑定为 ${binding?.level ?? d.BOUND_LEVEL}`
                    + `（${whoUuid ? `uuid=${whoUuid}` : '没有 uuid（只按名字绑定）'}${weak ? '，弱绑定' : ''}，`
                    + `面板会话 ${consumed.record?.sessionId ?? '-'}）`);
                return {
                    ok: true,
                    agent: name,
                    name: whoName,
                    uuid: whoUuid,
                    level: binding?.level ?? d.BOUND_LEVEL,
                    weak,
                    sessionId: consumed.record?.sessionId ?? null,
                };
            } catch (e) {
                return { ok: false, reason: 'exception', detail: reasonOf(e) };
            }
        },

        /** 游戏内 !recover 的唯一写路径；核销、退役、改挂和缓存写入都在服务端完成。 */
        recover({ agentName, code, playerName, uuid = null }) {
            const d = runtime();
            const name = String(agentName ?? '');
            const whoName = typeof playerName === 'string' ? playerName.trim() : '';
            const whoUuid = typeof uuid === 'string' && uuid ? uuid : null;
            const raw = String(code ?? '').trim();
            if (!whoName) return { ok: false, reason: 'no-agent' };
            if (!raw) return { ok: false, reason: 'need-code' };
            try {
                let why = null;
                const out = d.mutatePeople((store) => {
                    const r = d.recoverAvatar(store, { code: raw, avatarName: name, actorName: whoName });
                    if (!r.result.ok) { why = r.result.reason; return null; }
                    return { store: r.store, result: r.result };
                });
                if (!out.ok) return { ok: false, reason: 'people-write-failed', detail: out.reason };
                if (out.skipped) return { ok: false, reason: why ?? 'unknown' };

                const person = out.result.person;
                const idOut = mutateStoreFile(d, d.identityFileOf(name), (store) => {
                    const bound = d.bindFromCode(store, {
                        code: null,
                        uuid: whoUuid,
                        name: whoName,
                        level: d.BOUND_LEVEL,
                    });
                    return { store: bound.store, result: bound.binding };
                }, { what: `${name} 的身份表` });
                d.recordClaim?.({ uuid: whoUuid, name: whoName });
                if (!idOut.ok) {
                    return {
                        ok: false,
                        reason: 'identity-write-failed',
                        detail: idOut.reason,
                        person: { id: person.id, name: person.name },
                        retired: out.result.retired ?? 0,
                    };
                }
                return {
                    ok: true,
                    agent: name,
                    name: whoName,
                    uuid: whoUuid,
                    level: d.BOUND_LEVEL,
                    person: { id: person.id, name: person.name },
                    retired: out.result.retired ?? 0,
                };
            } catch (e) {
                return { ok: false, reason: 'exception', detail: reasonOf(e) };
            }
        },
        /** 白名单成功后记录邀请人；people 写入只允许在这里发生。 */
        recordInvite({ agentName, playerName, actorName, uuid = null }) {
            const d = runtime();
            const name = String(agentName ?? '');
            const target = String(playerName ?? '').trim();
            const actor = String(actorName ?? '').trim();
            if (!target) return { ok: false, reason: 'need-player' };
            if (!actor) return { ok: false, reason: 'no-agent' };
            try {
                const hit = typeof d.resolveIdentityAuthority === 'function'
                    ? d.resolveIdentityAuthority(name, { uuid, name: actor })
                    : { level: null, reason: 'authority-unavailable' };
                if (hit.level !== d.BOUND_LEVEL) {
                    return {
                        ok: false,
                        reason: hit.reason ?? 'not-owner',
                        detail: hit.level ? 'owner-required' : undefined,
                    };
                }
                const out = d.mutatePeople((store) => {
                    const ens = d.ensurePerson(store, { name: target });
                    const person = ens.result.person;
                    person.state = d.PERSON_STATE.ACTIVE;
                    person.invited_by = actor;
                    person.invited_at = Date.now();
                    return { store: ens.store, result: { person, created: ens.result.created === true } };
                });
                if (!out.ok) return { ok: false, reason: 'people-write-failed', detail: out.reason };
                return { ok: true, player: { id: out.result.person.id, name: out.result.person.name }, created: out.result.created === true };
            } catch (e) {
                return { ok: false, reason: 'exception', detail: reasonOf(e) };
            }
        },

        /** 白名单移除成功后把 person 标成 revoked；人表不删除，保留审计痕迹。 */
        recordRevoke({ agentName, playerName, actorName, uuid = null }) {
            const d = runtime();
            const name = String(agentName ?? '');
            const target = String(playerName ?? '').trim();
            const actor = String(actorName ?? '').trim();
            if (!target) return { ok: false, reason: 'need-player' };
            if (!actor) return { ok: false, reason: 'no-agent' };
            try {
                const hit = typeof d.resolveIdentityAuthority === 'function'
                    ? d.resolveIdentityAuthority(name, { uuid, name: actor })
                    : { level: null, reason: 'authority-unavailable' };
                if (hit.level !== d.BOUND_LEVEL) {
                    return {
                        ok: false,
                        reason: hit.reason ?? 'not-owner',
                        detail: hit.level ? 'owner-required' : undefined,
                    };
                }
                const out = d.mutatePeople((store) => {
                    const person = d.findPerson(store, { name: target });
                    if (!person) return null;
                    person.state = d.PERSON_STATE.REVOKED;
                    person.revoked_at = Date.now();
                    person.revoked_by = actor;
                    return { store, result: { id: person.id, name: person.name } };
                });
                if (!out.ok) return { ok: false, reason: 'people-write-failed', detail: out.reason };
                return {
                    ok: true,
                    changed: out.skipped !== true,
                    person: out.skipped ? null : { id: out.result.id, name: out.result.name },
                };
            } catch (e) {
                return { ok: false, reason: 'exception', detail: reasonOf(e) };
            }
        },
        revokeSessionCodes({ sessionId, agentNames = [] }) {
            const d = runtime();
            const { recordIdentityEvent = () => {}, log = () => {} } = d;
            const sid = String(sessionId ?? '');
            let removed = 0;
            if (!sid) return { ok: true, removed };
            try {
                for (const name of agentNames) {
                    const out = mutateStoreFile(d, d.codesFileOf(name), (store) => {
                        if (!store.codes.some((c) => c.sessionId === sid)) return null;
                        const r = d.revokeSessionCodes(store, sid);
                        return r.removed > 0 ? { store: r.store, result: r.removed } : null;
                    }, {
                        what: `${name} 的绑定码表`,
                        verify: (store) => !store.codes.some((c) => c.sessionId === sid),
                    });
                    if (out.ok && out.result > 0) {
                        removed += out.result;
                        log(`[mindserver] 面板会话 ${sid} 断开：作废 ${out.result} 个未核销绑定码（${name}）`);
                    }
                }
                return { ok: true, removed };
            } catch (e) {
                return { ok: false, reason: reasonOf(e) };
            }
        },
    };
}

export default createLocalIdentityImpl;