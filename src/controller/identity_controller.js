/**
 * identity 域的 **controller**（协议适配层）。
 *
 * ── 这一层放什么 ──────────────────────────────────────────────────────
 * 协议（socket 事件）进来 → 解析/校验 → 调能力 → 组装回执。**不写业务**。
 *
 * ── 本文件在 P1 阶段的真实状态（诚实说明）─────────────────────────────
 * P1 是 **move-only**：下面这些处理器是**从 `mindcraft/mindserver.js` 的
 * `io.on('connection')` 里整段搬来的，一个字符都没改**（含注释与缩进）。
 * 业务逻辑**尚未**下沉到 service/logic —— 那属于 P2/P3。
 * 所以"只做协议适配"是**这一层的目标与边界**，不是它今天已经达到的水平。
 *
 * ── 为什么外面套一个裸块 `{ … }` ─────────────────────────────────────
 * 原代码在 `io.on('connection')` 里是 8 空格缩进。裸块让搬过来的正文
 * **保持原缩进**，这样 `sha256` 可以与拆分前逐字节比对（见台账
 * `docs/audit-r11/fix-probe-rest.md` 的「P1 controller 拆分」小节）。
 * 不要"顺手"把它缩进到 4 空格 —— 那会让等价性证明失效。
 *
 * ── 依赖怎么来的 ──────────────────────────────────────────────────────
 * 历史目录（`src/mindcraft/**`）**不许**被 controller import（eslint
 * `no-restricted-imports` + ADR-0002）。所以本文件**不 import 任何业务实现**：
 * 需要的名字由装配点 `mindserver.js` 通过 `deps` 注入。
 * 这样这一层天然可以在离线单测里用假 deps 驱动。
 *
 * 负责的事件：`identity-status`、`identity-issue-code`、`identity-unbind`、`identity-recovery-issue`、`identity-recovery-revoke`、`identity-avatar-relink`
 */

export function registerIdentityController(socket, deps) {
    const {
        DEFAULT_CODE_TTL_MS, DEFAULT_RECOVERY_TTL_MS, PERSON_STATE, addCode, addRecoveryCode, codesFileOf,
        identityFileOf, isPanelConnection, knownAgent, linkAvatar, makeCode, makeRecoveryCode, mutatePeople,
        mutateStoreFile, peopleFileOf, personForAvatar, previewPeople, previewRecoveries, previewStatus,
        readPeopleStore, readServerOnlineMode, readStore, recordIdentityEvent, resolveIdentityPolicy,
        retireAvatar, revokeBinding, revokeRecoveryCodes, rootSettings, sourceIpOf, takeToken,
        // ★ 2026-11-17（identity-bind-player）：面板绑定要用的三个落库原语。
        //   controller 不许 import 历史目录，必须由装配点注入。
        ensurePerson, bindFromCode, writeStore,
    } = deps;

    // ⚠️ 以下整段从 mindserver.js 的 `io.on('connection')` 内**原样搬来**（连缩进都没动）。
    //    外层这个裸块就是为了保住原缩进 ⇒ 与拆分前逐字节可比。
    {
        // ---- 第四轮审计 ①：玩家身份绑定（面板 → 一次性码 → 游戏内 !claim）----
        //
        // 为什么由**面板**签发：面板持有人已经过握手 token 门（= 本机/可信客户端），
        // 是这套系统里唯一"能证明自己是谁"的一方。游戏内做不到（离线服务器不校验名字）。
        // 所以链路是：面板点"生成绑定码" → 这里造码写盘 → 人把码在游戏里输 `!claim ABCD-EFGH`
        // → agent 子进程核销并写 identity.json → 之后按 uuid 优先定级。
        //
        // 码的三条硬约束（都在 identity_store 里，这里只负责走流程）：
        //   ① 短时：TTL ≤ 5 分钟（传更大也会被压到 5 分钟）
        //   ② 单次：核销即删
        //   ③ 绑面板会话：码上记 socket.id；该 socket 断开 ⇒ 它签发的未核销码全部作废
        //
        // 诚实边界：码是**明文**写在 bots/<agent>/identity-codes.json 里。能读这个文件的人
        // 可以先自己核销（= 冒充主人）。本机制解决的是"游戏里改个名就冒充"，不是本机提权
        // （后者见 OPS-003 / F-RT-001；token 门与它同级，也不是权限边界）。
        socket.on('identity-status', (agentName, callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!isPanelConnection()) {
                console.warn(`[mindserver] 拒绝 identity-status：只允许面板连接（agent 通道不能签发/查看/解绑身份）`);
                cb({ ok: false, reason: 'panel_only' }); return;
            }
            const name = knownAgent(agentName);
            if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
            if (!takeToken(socket, 'identity-status', 30, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            try {
                const codeRead = readStore(codesFileOf(name));
                const idRead = readStore(identityFileOf(name));
                const st = previewStatus(codeRead.store);
                const bindings = previewStatus(idRead.store).bindings;
                // ★ t27：面板要能显示"当前是离线还是正版 + owner 策略"，
                //   否则用户不知道自己处在哪种状态（也就无从判断要不要去开正版验证）。
                let modeInfo = null;
                let modeError = null;
                try {
                    const online = readServerOnlineMode();
                    const cfg = (rootSettings?.identity_binding && typeof rootSettings.identity_binding === 'object')
                        ? rootSettings.identity_binding : {};
                    const pol = resolveIdentityPolicy({
                        onlineMode: online.onlineMode,
                        offlineOwnerMode: cfg.offline_owner_mode,
                        sessionMinutes: cfg.offline_session_minutes,
                    });
                    modeInfo = {
                        onlineMode: online.onlineMode,          // true/false/null(读不到)
                        source: online.source,
                        effective: pol.effective,               // persistent | session | deny
                        uuidTrusted: pol.uuidTrusted,
                        sessionMinutes: pol.sessionMinutes,
                        reason: pol.reason,
                    };
                } catch (e) {
                    // ★ R6 #74：原来裸 catch {} ⇒ 面板只看到 mode:null，分不清"读不到"与"正常"。
                    //   现在把原因带回（新增字段 modeError，既有字段语义不变）。
                    modeError = String(e?.message ?? e).slice(0, 160);
                    console.warn(`[mindserver] identity-status：读身份策略失败（面板会显示 unknown）：${modeError}`);
                }
                const peopleRead = readPeopleStore(peopleFileOf());
                const peoplePreview = previewPeople(peopleRead.store);
                cb({
                    ok: true,
                    agent: name,
                    mode: modeInfo,
                    modeError,
                    // t2 移交（R6 #69）：身份表损坏时 t2 会改名留证（readStore 带回 corrupt/backup）。
                    // 透出去，面板才能说"身份表损坏、已留证 <路径>"，而不是只看到"一个绑定都没有"。
                    corrupt: idRead.corrupt === true,
                    backup: idRead.backup ?? null,
                    // t8 残留：码表（identity-codes.json）损坏此前没透出 —— 面板只知道"没有待用码"，
                    // 分不清"真的没有"与"码表坏了"。补两个字段，口径与身份表一致。
                    codesCorrupt: codeRead.corrupt === true,
                    codesBackup: codeRead.backup ?? null,
                    // 码本身不在这里回（它只出现在"刚生成"那一次的回执里）——
                    // 免得任何持 token 的客户端随手一拉就能捡走别人还没用的码。
                    pendingCodes: st.codes.map((c) => ({ expiresAt: c.expiresAt, sessionId: c.sessionId })),
                    bindings,
                    // ★ 决策 A：人表（权威）+ 恢复码一览。**新增字段，不改旧字段形状**
                    people: peoplePreview.people,
                    peopleTotal: peoplePreview.total,
                    peopleCorrupt: peopleRead.corrupt === true,
                    peopleBackup: peopleRead.backup ?? null,
                    recoveries: previewRecoveries(peopleRead.store),
                    // 这只 bot 当前挂在谁名下（people 口径；null = 没挂 ⇒ 缓存里的权限不生效）
                    thisBotPerson: (() => {
                        const o = personForAvatar(peopleRead.store, name);
                        return o ? { id: o.person.id, name: o.person.name, state: o.person.state } : null;
                    })(),
                });
            } catch (e) {
                cb({ ok: false, reason: String(e?.message ?? e) });
            }
        });

        socket.on('identity-issue-code', (agentName, callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!isPanelConnection()) {
                console.warn(`[mindserver] 拒绝 identity-issue-code：只允许面板连接（agent 通道不能签发/查看/解绑身份）`);
                cb({ ok: false, reason: 'panel_only' }); return;
            }
            const name = knownAgent(agentName);
            if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
            if (!takeToken(socket, 'identity-issue-code', 5, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            try {
                const code = makeCode();
                const file = codesFileOf(name);
                // ★ R6 #21：写前 CAS（见 mutateStoreFile 的说明）—— 面板签发与游戏内核销
                //   是两个进程，裸的"读-算-写"会让刚签发的码被抹掉、或让已核销的码复活。
                const added = mutateStoreFile(file, (store) => {
                    const r = addCode(store, {
                        code, agent: name, sessionId: socket.id ?? null, ttlMs: DEFAULT_CODE_TTL_MS,
                    });
                    return { store: r.store, result: r.record };
                }, {
                    what: `${name} 的绑定码表`,
                    verify: (store) => store.codes.some((c) => c.code === code),
                });
                if (!added.ok) { cb({ ok: false, reason: `写码失败：${added.reason}` }); return; }
                console.log(`[mindserver] 为 ${name} 生成身份绑定码（5 分钟有效，单次使用，会话 ${socket.id ?? '-'}）`);
                // 身份事件是**旁路**：写不进去只记日志，不影响这次签发的结果（events.md §11-1 硬约束 1）
                recordIdentityEvent('identity.invite',
                    { person: null, avatar: name, by: 'panel' },
                    { avatarId: name, sourceIp: sourceIpOf(socket) });
                cb({ ok: true, agent: name, code, expiresAt: added.result.expiresAt, ttlMs: DEFAULT_CODE_TTL_MS });
            } catch (e) {
                cb({ ok: false, reason: String(e?.message ?? e) });
            }
        });

        /**
         * ★ 2026-11-17（用户决策 ①）：**面板直接把在线玩家设为 owner**。
         *
         * 为什么需要它：原来要让玩家拿 owner 权限，必须面板生成码
         * → 玩家进游戏输 `!claim <码>`。用户反馈「又要进游戏绑定，很麻烦」。
         *
         * 安全性：这条路径**不新开口子**——
         *   · 面板访问本身要 token，而 token 已能启停/销毁 agent（凭据强度原就≥ owner）；
         *   · 写入走的是和 `!claim` **完全相同** 的三步：ensurePerson → linkAvatar → bindFromCode；
         *   · 只能绑**人表里已存在或合法名字**，且同一分身已归别人时拒绝（avatar-taken）。
         *
         * 与多人多 agent 设计的关系（重要）：
         *   这里**不碰** `permissions.owner`（单值字符串，改它等于把多人模型降级成单人），
         *   而是写入「每 agent 一份」的 binding 表 + 共享的 people 表 ——
         *   于是多个玩家、多只 bot 各自独立认人，且同一个人可以挂多个分身。
         *   权限判定走 `resolveIdentityAuthority`（people 校真， fail-closed）。
         */
        socket.on('identity-bind-player', (agentName, who, callback) => {
            if (typeof who === 'function') { callback = who; who = {}; }
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!isPanelConnection()) {
                console.warn('[mindserver] 拒绝 identity-bind-player：只允许面板连接');
                cb({ ok: false, reason: 'panel_only' }); return;
            }
            const name = knownAgent(agentName);
            if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
            if (!takeToken(socket, 'identity-bind-player', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            const playerName = typeof who?.name === 'string' ? who.name.trim() : '';
            const uuid = typeof who?.uuid === 'string' && who.uuid ? who.uuid : null;
            const level = typeof who?.level === 'string' && who.level ? who.level : 'owner';
            if (!playerName) { cb({ ok: false, reason: 'name_required' }); return; }
            try {
                // 1) 人表：同一个人可跳 bot / 跳存档（people 是权威表）
                const linked = mutatePeople((store) => {
                    const ens = ensurePerson(store, { name: playerName });
                    const person = ens.result.person;
                    if (person.state === PERSON_STATE.REVOKED) {
                        return { store, result: { ok: false, reason: 'person-revoked', name: person.name } };
                    }
                    const link = linkAvatar(ens.store, { avatarName: name, personId: person.id });
                    if (!link.result.ok) return { store: ens.store, result: { ok: false, reason: link.result.reason } };
                    return { store: ens.store, result: { ok: true, person } };
                });
                if (!linked.ok || linked.result?.ok === false) {
                    cb({ ok: false, reason: linked.result?.reason ?? linked.reason ?? 'people-write-failed' });
                    return;
                }
                // 2) 本 agent 的 binding（uuid 优先；离线服时 uuid 由名字派生，会被标成 weak）
                const idPath = identityFileOf(name);
                const idRead = readStore(idPath);
                const bound = bindFromCode(idRead.store, { code: null, uuid, name: playerName, level });
                const idWrite = writeStore(idPath, bound.store);
                if (!idWrite.ok) { cb({ ok: false, reason: `写绑定表失败：${idWrite.reason}` }); return; }
                console.log(`[mindserver] 面板把玩家 ${playerName} 绑为 ${name} 的 ${level}`
                    + `（${uuid ? `uuid=${uuid}` : '无 uuid，仅按名字'}）`);
                recordIdentityEvent('identity.bind.player',
                    { person: linked.result?.person?.id ?? null, avatar: name, by: 'panel' },
                    { avatarId: name, sourceIp: sourceIpOf(socket) });
                cb({ ok: true, agent: name, name: playerName, level, weak: bound.binding?.weak === true });
            } catch (e) {
                cb({ ok: false, reason: String(e?.message ?? e) });
            }
        });

        socket.on('identity-unbind', (agentName, who, callback) => {
            if (typeof who === 'function') { callback = who; who = {}; }
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!isPanelConnection()) {
                console.warn(`[mindserver] 拒绝 identity-unbind：只允许面板连接（agent 通道不能签发/查看/解绑身份）`);
                cb({ ok: false, reason: 'panel_only' }); return;
            }
            const name = knownAgent(agentName);
            if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
            if (!takeToken(socket, 'identity-unbind', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            try {
                const file = identityFileOf(name);
                const uuid = typeof who?.uuid === 'string' ? who.uuid : null;
                const person = typeof who?.name === 'string' ? who.name : null;
                if (!uuid && !person) { cb({ ok: false, reason: 'need_uuid_or_name' }); return; }
                // ★ R6 #21：写前 CAS —— 绑定表同样与 agent 侧的读写并发。
                const out = mutateStoreFile(file, (store) => {
                    const r = revokeBinding(store, { uuid, name: person });
                    return { store: r.store, result: r.removed };
                }, { what: `${name} 的身份表` });
                if (!out.ok) { cb({ ok: false, reason: `写绑定表失败：${out.reason}` }); return; }
                console.log(`[mindserver] 已解绑 ${name} 的玩家 ${person ?? uuid}（移除 ${out.result} 条）`);
                recordIdentityEvent('identity.revoke',
                    { person, avatar: name, by: 'panel', removed: out.result },
                    { avatarId: name, sourceIp: sourceIpOf(socket) });
                cb({ ok: true, agent: name, removed: out.result });
            } catch (e) {
                cb({ ok: false, reason: String(e?.message ?? e) });
            }
        });

        // ---- 阶段 2 收尾：人表操作（恢复码 / 改挂 avatar）。只给面板，各带限流 ----
        socket.on('identity-recovery-issue', (personId, callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!isPanelConnection()) {
                console.warn('[mindserver] 拒绝 identity-recovery-issue：只允许面板连接');
                cb({ ok: false, reason: 'panel_only' }); return;
            }
            if (!takeToken(socket, 'identity-recovery-issue', 5, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            const pid = String(personId ?? '').trim();
            if (!pid) { cb({ ok: false, reason: 'need_person_id' }); return; }
            try {
                const code = makeRecoveryCode();
                let why = null;
                // 人表自己带锁与 rev（mutatePeople），不套身份表那套 CAS
                const out = mutatePeople((store) => {
                    const r = addRecoveryCode(store, {
                        personId: pid, code, ttlMs: DEFAULT_RECOVERY_TTL_MS, createdBy: 'panel',
                    });
                    if (!r.result.ok) { why = r.result.reason; return null; }
                    return { store: r.store, result: r.result.record };
                });
                if (!out.ok) { cb({ ok: false, reason: `写人表失败：${out.reason}` }); return; }
                if (out.skipped) { cb({ ok: false, reason: why ?? 'unknown' }); return; }
                console.log(`[mindserver] 为人 ${pid} 生成恢复码（一次性，${DEFAULT_RECOVERY_TTL_MS / 60000} 分钟有效）`);
                recordIdentityEvent('identity.recover',
                    { person: pid, avatar: null, by: 'panel' },
                    { sourceIp: sourceIpOf(socket) });
                cb({ ok: true, personId: pid, code, expiresAt: out.result.expires_at, ttlMs: DEFAULT_RECOVERY_TTL_MS });
            } catch (e) { cb({ ok: false, reason: String(e?.message ?? e) }); }
        });

        socket.on('identity-recovery-revoke', (personId, callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!isPanelConnection()) {
                console.warn('[mindserver] 拒绝 identity-recovery-revoke：只允许面板连接');
                cb({ ok: false, reason: 'panel_only' }); return;
            }
            if (!takeToken(socket, 'identity-recovery-revoke', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            const pid = String(personId ?? '').trim();
            if (!pid) { cb({ ok: false, reason: 'need_person_id' }); return; }
            try {
                const out = mutatePeople((store) => {
                    const r = revokeRecoveryCodes(store, { personId: pid });
                    if (!r.result.removed) return null;
                    return { store: r.store, result: r.result.removed };
                });
                if (!out.ok) { cb({ ok: false, reason: `写人表失败：${out.reason}` }); return; }
                // 撤销恢复码 = 对一个「人」的安全动作，归 identity.revoke（payload.scope 区分是哪一种）
                recordIdentityEvent('identity.revoke',
                    { person: pid, avatar: null, by: 'panel', scope: 'recovery-code', removed: out.result ?? 0 },
                    { sourceIp: sourceIpOf(socket) });
                cb({ ok: true, personId: pid, removed: out.result ?? 0 });
            } catch (e) { cb({ ok: false, reason: String(e?.message ?? e) }); }
        });

        socket.on('identity-avatar-relink', (agentName, personId, callback) => {
            if (typeof personId === 'function') { callback = personId; personId = null; }
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!isPanelConnection()) {
                console.warn('[mindserver] 拒绝 identity-avatar-relink：只允许面板连接');
                cb({ ok: false, reason: 'panel_only' }); return;
            }
            const name = knownAgent(agentName);
            if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
            if (!takeToken(socket, 'identity-avatar-relink', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            const pid = String(personId ?? '').trim();
            if (!pid) { cb({ ok: false, reason: 'need_person_id' }); return; }
            try {
                let why = null;
                const out = mutatePeople((store) => {
                    const person = (store.people ?? []).find((p) => p.id === pid);
                    if (!person) { why = 'no-person'; return null; }
                    if (person.state === PERSON_STATE.REVOKED) { why = 'person-revoked'; return null; }
                    const retired = retireAvatar(store, { avatarName: name }).result.retired;
                    const link = linkAvatar(store, { avatarName: name, personId: pid });
                    if (!link.result.ok) { why = link.result.reason; return null; }
                    return { store, result: { retired, person: person.name } };
                });
                if (!out.ok) { cb({ ok: false, reason: `写人表失败：${out.reason}` }); return; }
                if (out.skipped) { cb({ ok: false, reason: why ?? 'unknown' }); return; }
                console.log(`[mindserver] 把 ${name} 改挂到人 ${out.result.person}（退役旧记录 ${out.result.retired} 条）`);
                recordIdentityEvent('identity.relink',
                    { person: out.result.person, avatar: name, by: 'panel', retired: out.result.retired },
                    { avatarId: name, sourceIp: sourceIpOf(socket) });
                cb({ ok: true, agent: name, person: out.result.person, retired: out.result.retired });
            } catch (e) { cb({ ok: false, reason: String(e?.message ?? e) }); }
        });
    }
}
