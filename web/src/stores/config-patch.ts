/**
 * 设置页「同步表单 / 算 patch」的纯逻辑（R8 P2-8）。
 *
 * ★ 为什么单独一个无依赖模块：这个缺陷的根因是**共享引用**，不是 UI 事件。
 *   旧代码 `Object.assign(form.network, d.network)` 只做浅拷贝 ⇒
 *   `form.network.players` 与"比较基准" `d.network.players` 是**同一个数组**。
 *   于是「新增玩家」那一下 `form.network.players.push(name)` 同时改掉了基准 ⇒
 *   `diffOf('network')` 逐键比较时 `JSON.stringify` 两边一模一样 ⇒ 判定"没变化" ⇒
 *   `PUT patch={}`（`save()` 里 `if (!Object.keys(patch).length) return`）⇒
 *   界面显示已添加、服务端白名单没动、刷新后玩家消失。
 *
 *   把这段抽成纯模块有两个好处：
 *     1. 只有一处真相：表单同步与 patch 计算永远是同一对函数；
 *     2. Node 可以直接 `import` 它做离线单测（见 web/scripts/config-patch-unit.mjs），
 *        断言"同步后新增玩家，patch 必须包含 players"，不需要浏览器、不需要 8080。
 *
 * ★ 为什么只对 network 做显式拷贝、其它三组仍是浅赋值：
 *   另外三组（identity/backup/runtime）的每个字段都是**原始值**（boolean/number/string），
 *   浅赋值不存在共享可变对象，deep clone 只会白白多一份拷贝；
 *   而 network.players 是数组 —— 数组是这里唯一会被"原地 push/filter"改到的值，
 *   所以必须复制。别为了"看起来统一"把其余三组也 deep clone：那会让
 *   "改了表单但基准没变"这个真正要保证的性质变得难以一眼看懂。
 */

/** 表单里 network 组的最小形状（不依赖 ConfigResponse，便于离线测试）。 */
export interface NetworkFormLike {
  bind: string
  nic: string
  whiteList: boolean
  enforceWhiteList: boolean
  onlineMode: boolean
  /** 服务端可能给 null/undefined（旧配置没有白名单段）；一律归一成数组。 */
  players?: readonly string[] | null
}

/**
 * 把服务端的白名单列表复制成**新数组**。
 *
 * 为什么连元素都要 String()+过滤：服务端 JSON 里可能混进 null/空串（手改配置文件），
 * 直接带进表单会让"删不掉的行"出现在界面上；归一成 `string[]` 后
 * push/filter/diff 的行为就都是确定的。
 */
export function copyPlayers(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const v of value) {
    if (typeof v !== 'string') continue
    const s = v.trim()
    if (s) out.push(s)
  }
  return out
}

/**
 * 服务端快照 → 表单（network 组）。
 *
 * 逐字段显式赋值而不是 `Object.assign`：唯一的目的是让 `players` 走 `copyPlayers`
 * （新数组）。写成显式赋值而不是"先 Object.assign 再补一行"，
 * 是为了让后来加字段的人**必须**在这里做一次决定：这个字段是值还是共享引用。
 */
export function syncNetworkForm(form: NetworkFormLike, src: NetworkFormLike | null | undefined): void {
  if (!src) return
  form.bind = src.bind
  form.nic = src.nic ?? ''
  form.whiteList = src.whiteList === true
  form.enforceWhiteList = src.enforceWhiteList === true
  form.onlineMode = src.onlineMode === true
  // ★ 这一行就是 P2-8 的修复点：必须是**新数组**，不能是 src.players 的引用。
  // R8-P2-8-COPY-BEGIN
  form.players = copyPlayers(src.players)
  // R8-P2-8-COPY-END
}

/**
 * 只算真正改过的键（避免"点一次保存重写整个配置文件"）。
 *
 * 用 JSON 逐键比较而不是 `===`：数组/对象要按内容比，
 * 但**前提是两边不共享同一个对象** —— 共享时内容永远相等，这正是 P2-8 的坑，
 * 所以调用方必须先 `syncNetworkForm`（复制）再 `diffGroup`。
 */
export function diffGroup(
  cur: object | null | undefined,
  base: object | null | undefined,
): Record<string, unknown> {
  if (!cur || !base) return {}
  const c = cur as Record<string, unknown>
  const b = base as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(c)) {
    if (JSON.stringify(c[k]) !== JSON.stringify(b[k])) out[k] = c[k]
  }
  return out
}
