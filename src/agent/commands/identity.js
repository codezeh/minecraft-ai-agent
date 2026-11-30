/**
 * 身份绑定命令（第四轮审计 ①，方案 C）。
 *
 * 这一条是**唯一的"给权限"入口**：面板（已过 token 门）生成一次性码，
 * 玩家在游戏里 `!claim <码>`，码核销后写 `bots/<agent>/identity.json`，
 * 之后 `permissions.resolveLevel` 按绑定表定级 —— 名字不再能换权限。
 *
 * 为什么不放在 actions.js 里：它跟"做事"无关，是身份/授权这一层的命令；
 * 单独一个文件（`identityList`）让"授权入口只有这一处"在目录结构上就看得出来。
 */
import { recordClaim, BOUND_LEVEL } from '../../mindcraft/identity_store.js';
// 阶段 2 切片 2：邀请/撤销 = 改"人"与白名单，走 people_store + 服务端 RCON（不双写 whitelist.json）
import { mutatePeople, ensurePerson, findPerson, linkAvatar, PERSON_STATE } from '../../mindcraft/people_store.js';
// ★ 决策 A：people 为权威，identity.json 只是本 bot 的绑定缓存 —— 判定只走这一个入口
import { resolveIdentityAuthority, explainAuthorityReason } from '../../mindcraft/identity_authority.js';
import { applyWhitelist } from '../library/whitelist_gate.js';
import { serverProxy } from '../mindserver_proxy.js';
// 面板按钮的**唯一真相**住在 permissions.js（拒绝话术与 !claim 都引它，改一处即可）
import { PANEL_CODE_LOCATION } from '../permissions.js';

/**
 * 取发言人这一局的 uuid。
 *
 * 为什么用 `bot.players[name].uuid`：mineflayer 在玩家列表里给的 uuid 就是服务端认的那个
 * （离线模式下由名字派生，仍然是**服务端生成**，不是客户端随便报的字符串 —— 比名字稳）。
 * 取不到就退回只按名字绑（并明确告诉玩家"没拿到 uuid"）。
 *
 * @param {object} agent
 * @param {string|null} author
 * @returns {{uuid:string|null, name:string|null}}
 */
export function whois(agent, author) {
    const name = typeof author === 'string' && author.trim() ? author.trim() : null;
    if (!name) return { uuid: null, name: null };
    let uuid = null;
    try {
        const p = agent?.bot?.players?.[name];
        if (p && typeof p.uuid === 'string') uuid = p.uuid;
    } catch { /* 玩家列表可能还没同步 */ }
    return { uuid, name };
}

/**
 * `!claim <code>`：agent 只把聊天发言人上报给 mindserver；码核销、人表、身份缓存和会话记录都在服务端完成。
 * 失败一律不改文件；本地 recordClaim 只更新本进程内存，让离线 session 立即生效。
 */
async function claim(agent, code, rpc = serverProxy) {
    const who = whois(agent, agent?.command_author ?? null);
    if (!who.name) {
        return '[身份] 没能识别你是谁（没有发言人），这次绑定没有生效。';
    }
    const raw = String(code ?? '').trim();
    if (!raw) {
        return `[身份] 用法：!claim <码>（例如 !claim ABCD-EFGH）。码从面板取：${PANEL_CODE_LOCATION}。`;
    }

    const out = await rpc.claimIdentity({ code: raw, playerName: who.name, uuid: who.uuid });
    if (!out || typeof out !== 'object') {
        return '[身份] 绑定失败：控制面没有返回有效结果。这次没有改动任何东西，请稍后重试。';
    }
    if (out.ok === true) {
        recordClaim({ uuid: who.uuid, name: who.name });
        const how = who.uuid ? `uuid=${who.uuid}` : '没有 uuid（只按名字绑定）';
        const level = out.level ?? 'owner';
        if (out.weak === true) {
            return `[身份] 码已核销，但你这条绑定是**弱绑定**：服务端下发的 uuid 由名字派生`
                + `（离线服 online-mode=false），任何人把客户端名改成「${who.name}」都会拿到同一个 uuid。`
                + ' 因此它**不能证明你是你**：离线服上要么按当前策略只聊天/仅限刚才那段时间，'
                + '要么开正版验证，或装登录插件（如 AuthMe）。';
        }
        return `[身份] 绑定成功：你现在的等级是 ${level}（${how}）。`;
    }

    const why = String(out.reason ?? 'unknown');
    if (why === 'avatar-taken') {
        const owner = out.ownerName ? `「${out.ownerName}」` : '别人';
        return `[身份] 这只分身已经挂在${owner}名下，不能直接 claim。`
            + '这个码没有核销。要换挂：让面板「改挂到这只 bot」，或原主人先解绑。';
    }
    if (why === 'no-codes') {
        const diagnostic = out.diagnostic ? `（码文件：${out.diagnostic}）` : '';
        return `[身份] 现在没有可用的绑定码。取码：打开面板 → ${PANEL_CODE_LOCATION}`
            + `（5 分钟内有效、只能用一次）。${diagnostic}`;
    }
    if (why === 'lock-busy') {
        return '[身份] 绑定失败：码表正被另一个进程占用（面板可能正在签发/作废绑定码），'
            + '这次没有核销任何码，请过几秒**重试**一次。';
    }
    if (why === 'invalid') {
        return '[身份] 绑定码无效或已被使用（每码只能用一次）。重新取码：打开面板 → '
            + `${PANEL_CODE_LOCATION}。`;
    }
    if (why === 'code-write-failed') {
        return `[身份] 绑定失败：码表写不进去（${out.detail || '未知原因'}）。这次没有核销任何码，`
            + '请检查目录权限后重试。';
    }
    if (why === 'people-write-failed') {
        return `[身份] 码已核销，但人表（people）写不进去（${out.detail || '未知原因'}）——这次绑定**没有生效**，`
            + '请让面板核对后再要一个新码。';
    }
    if (why === 'person-revoked') {
        return '[身份] 码已核销，但这个玩家身份已撤销，绑定没有生效。请让面板核对后再要一个新码。';
    }
    if (why === 'identity-write-failed') {
        return `[身份] 绑定失败：写身份缓存出错（${out.detail || '未知原因'}）。`
            + '码已核销，这次绑定没有生效，请让面板核对。';
    }
    if (why === 'agent_only' || why === 'mindserver_unavailable' || why === 'timeout'
        || why === 'emit_error' || why === 'bad_ack') {
        return `[身份] 绑定失败：控制面暂时不可用（${why}）。这次没有改动任何东西，请稍后重试。`;
    }
    if (why === 'rate_limited') return '[身份] 绑定太频繁，请稍后再试。';
    if (why === 'need-code') return `[身份] 用法：!claim <码>。码从面板取：${PANEL_CODE_LOCATION}。`;
    if (why === 'no-agent') return '[身份] 没能识别你是谁（没有发言人），这次绑定没有生效。';
    return `[身份] 绑定失败：${out.detail || why}。`;
}
/**
 * 判断发言人是不是这只 bot 的 **owner**（`!invite`/`!revoke` 的权限来源）。
 *
 * 口径：只有已绑定的 owner 能邀请——"玩家自己邀请朋友"，而不是"面板替所有人决定"。
 * 未绑定时明确拒绝，并告诉他先 `!claim`。
 */
export function ownerGate(agent) {
    const who = whois(agent, agent?.command_author ?? null);
    if (!who.name) return { ok: false, say: '[身份] 没能识别你是谁（没有发言人），这次操作没有生效。' };
    const agentName = agent?.name ?? agent?.bot?.username ?? 'agent';
    // ★ 决策 A：唯一判定入口（people 校真，fail-closed），不再自己读表拼判据
    const hit = resolveIdentityAuthority(agentName, { uuid: who.uuid, name: who.name });
    if (!hit.level) {
        const why = hit.reason === 'expired' ? '你的绑定已过期，请重新 !claim。'
            : hit.reason === 'unbound' ? '你还没绑定这只分身。先在面板拿一次性码，然后 !claim <码>。'
                : `${explainAuthorityReason(hit.reason)}——先 !claim，或让面板把这只分身「改挂」到你名下。`;
        return { ok: false, say: `[身份] ${why}` };
    }
    if (hit.level !== BOUND_LEVEL) {
        return { ok: false, say: `[身份] 你的权限是 ${hit.level}，不是 ${BOUND_LEVEL}；邀请/撤销只给 owner。` };
    }
    return { ok: true, who, binding: hit };
}

/**
 * `!invite <玩家名>`：把一个人加进"人"表 + 让服务端把他加进白名单。
 *
 * 顺序很重要：**先让服务端改白名单，成功了才写人表**。
 * 反过来写会造出"表里说邀请了、服务端其实没加"的假记录（R6 的假成功就是这么来的）。
 */
export async function invite(agent, playerName, apply = applyWhitelist) {
    const gate = ownerGate(agent);
    if (!gate.ok) return gate.say;
    const target = String(playerName ?? '').trim();
    if (!target) return '[身份] 用法：!invite <玩家名>（对方用同一个名字进服）。';

    const wl = await apply('add', target);
    if (!wl.ok) {
        return `[身份] 没加进白名单，所以这次邀请**没有生效**：${wl.reason}`
            + (wl.reply ? `（服务端原文：${wl.reply}）` : '');
    }

    // ★ 决策 A：`!invite` 只建"人"并记邀请人，**不再把这只 bot 挂到被邀请人**。
    //   原来那样做等于邀请一次就把分身判给别人（owner 立刻失去权威）——与 people 权威冲突。
    const out = mutatePeople((store) => {
        const ens = ensurePerson(store, { name: target });
        const person = ens.result.person;
        person.state = PERSON_STATE.ACTIVE;
        person.invited_by = gate.who.name;
        person.invited_at = Date.now();
        return { store: ens.store, result: { person } };
    });
    if (!out.ok) {
        return `[身份] 白名单已加，但人表写不进去（${out.reason}）——这次邀请只完成了一半，请让面板核对。`;
    }
    return `[身份] 已邀请 ${target}：白名单已生效（服务端确认），并把他/她记进人表。`
        + ` ${target} 现在可以用这个名字进服。`;
}

/**
 * `!revoke <玩家名>`：撤邀请——先让服务端移出白名单，成功了再把状态标成 revoked。
 * 人表**不删**（留证：谁在什么时候撤过谁）。
 */
export async function revoke(agent, playerName, apply = applyWhitelist) {
    const gate = ownerGate(agent);
    if (!gate.ok) return gate.say;
    const target = String(playerName ?? '').trim();
    if (!target) return '[身份] 用法：!revoke <玩家名>。';

    const wl = await apply('remove', target);
    if (!wl.ok) {
        return `[身份] 没能把他移出白名单，所以这次撤销**没有生效**：${wl.reason}`
            + (wl.reply ? `（服务端原文：${wl.reply}）` : '');
    }

    const out = mutatePeople((store) => {
        const person = findPerson(store, { name: target });
        if (!person) return null;                       // 不在人表：白名单已移出，无事可做
        person.state = PERSON_STATE.REVOKED;
        person.revoked_at = Date.now();
        person.revoked_by = gate.who.name;
        return { store, result: { person } };
    });
    if (!out.ok) {
        return `[身份] 白名单已移出，但人表写不进去（${out.reason}）——请让面板核对。`;
    }
    return `[身份] 已撤销 ${target} 的邀请：服务端已把他/她移出白名单。`
        + (out.skipped ? '（人表里本来就没有这个人，只改了白名单。）' : '');
}

/**
 * `!recover <码>`：核销 person 级恢复码、退役旧 avatar、改挂和绑定缓存全部由服务端一次完成。
 * 本进程只上报聊天发言人和本地 session 记录，不直接写身份文件。
 */
export async function recover(agent, code, rpc = serverProxy) {
    const who = whois(agent, agent?.command_author ?? null);
    if (!who.name) return '[身份] 没能识别你是谁（没有发言人），这次恢复没有生效。';
    const raw = String(code ?? '').trim();
    if (!raw) {
        return '[身份] 用法：!recover <恢复码>（码从面板人表的「生成恢复码」取：一次性、有有效期）。';
    }

    const out = await rpc.recoverIdentity({ code: raw, playerName: who.name, uuid: who.uuid });
    if (!out || typeof out !== 'object') {
        return '[身份] 恢复失败：控制面没有返回有效结果。这次没有改动任何东西，请稍后重试。';
    }
    if (out.ok === true) {
        recordClaim({ uuid: who.uuid, name: who.name });
        const personName = out.person?.name ?? who.name;
        return `[身份] 恢复成功：这只分身现在归「${personName}」所有（旧的分身记录已退役），`
            + `你现在的等级是 ${out.level ?? 'owner'}。`
            + (out.retired ? `（退役旧记录 ${out.retired} 条）` : '');
    }

    const why = String(out.reason ?? 'unknown');
    if (why === 'identity-write-failed') {
        recordClaim({ uuid: who.uuid, name: who.name });
        const personName = out.person?.name ?? who.name;
        return `[身份] 已把这只分身挂到「${personName}」名下，但绑定缓存写不进去`
            + `（${out.detail || '未知原因'}）——请让面板核对。`;
    }
    if (why === 'people-write-failed') {
        return `[身份] 恢复失败：人表正被占用或写不进去（${out.detail || '未知原因'}），请过几秒重试。`;
    }
    if (why === 'person-revoked') {
        return '[身份] 这个恢复码对应的人已被撤销（state=revoked），恢复没有生效。请让主人在面板重新启用后再要新码。';
    }
    if (why === 'invalid' || why === 'no-codes' || why === 'empty') {
        return '[身份] 恢复码无效、已用过或已过期（一次性码）。请让面板重新生成。';
    }
    if (why === 'no-person') return '[身份] 恢复码对应的人不在人表里（数据不一致），恢复没有生效。';
    if (why === 'agent_only' || why === 'mindserver_unavailable' || why === 'timeout'
        || why === 'emit_error' || why === 'bad_ack') {
        return `[身份] 恢复失败：控制面暂时不可用（${why}）。这次没有改动任何东西，请稍后重试。`;
    }
    if (why === 'rate_limited') return '[身份] 恢复太频繁，请稍后再试。';
    if (why === 'need-code') return '[身份] 用法：!recover <恢复码>（一次性、有有效期）。';
    if (why === 'no-agent') return '[身份] 没能识别你是谁（没有发言人），这次恢复没有生效。';
    return `[身份] 恢复失败：${out.detail || why}。这次没有改动任何东西。`;
}
export const identityList = [
    {
        name: '!claim',
        description: 'Bind your in-game identity with the one-time code shown on the panel (grants the level tied to that code).',
        params: {
            code: { type: 'string', description: 'One-time binding code from the panel, e.g. ABCD-EFGH.' },
        },
        perform: function (agent, code, rpc) {
            return claim(agent, code, rpc);
        },
    },
    {
        name: '!invite',
        description: 'Invite a player: add them to the server whitelist and record them as a person (owner only).',
        params: {
            player: { type: 'string', description: 'Their in-game name.' },
        },
        perform: function (agent, player) {
            return invite(agent, player);
        },
    },
    {
        name: '!revoke',
        description: 'Revoke an invitation: remove them from the whitelist (owner only). Keeps an audit record.',
        params: {
            player: { type: 'string', description: 'Their in-game name.' },
        },
        perform: function (agent, player) {
            return revoke(agent, player);
        },
    },
    {
        name: '!recover',
        description: 'Recover ownership of this bot with a one-time person-level recovery code from the panel.',
        params: {
            code: { type: 'string', description: 'One-time recovery code from the panel, e.g. ABCD-EFGH-JKMN.' },
        },
        perform: function (agent, code, rpc) {
            return recover(agent, code, rpc);
        },
    },
];
