import { reactive, computed, watch } from 'vue'
import { store, currentAgent, refreshTerrain } from './agents'
import type { TerrainResponse } from '../api/types'

export const terrain = reactive({
  // 视图选项
  mode: 'around' as 'around' | 'full',
  radius: 48,
  lod: 2,
  showTypes: [true, true, true, true, true, true, true] as boolean[],
  yMin: -64,
  yMax: 320,
  topOnly: false,
  showFails: true,
  /**
   * ★ WEB-007：这份地形**属于哪个 agent / 哪个维度**。
   *   面板上显示的坐标必须和"当前选中的 bot 与它所在的世界"一致，否则导航诊断会被读反。
   */
  owner: '' as string,
  dimension: '' as string,
  // 解码后的缓存
  decoded: null as null | {
    x: Float32Array
    y: Float32Array
    z: Float32Array
    t: Uint8Array
    count: number
    bbox: { x0: number; x1: number; z0: number; z1: number; y0: number; y1: number }
    fails: { x: number; y: number; z: number; hits: number }[]
  },
  stats: '',
})

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * ★★★ WEB-007（2026-11-06 深度检查）：地形是**某一个 bot 在某一个维度**的世界的快照。
 *
 * 缺陷原貌：`decodeTerrain()` 无条件把结果写进全局 `terrain.decoded`，不带任何归属信息。于是：
 *   · 请求 A 的地形 → 中途切到 B → A 的响应**迟到**回来，直接覆盖 B 的视图
 *     （报告实测：请求 A、当前 B，屏幕上是 A 的坐标 101）；
 *   · 同一个 bot 换维度后旧数据仍然显示，没有任何失效判据；
 *   · `res` 不 ok / 没数据时只把 stats 写成原因，**旧 mesh 不清**（画面上留着上一张地图）。
 *
 * 修法：每次请求发出时记住"为谁、在哪个维度、第几次请求"，回来时三样都对得上才落盘；
 *   对不上一律丢弃（并说明原因）。数据为空时把 decoded 显式清成 null，
 *   让画布据此把实例数清 0（而不是继续画旧的）。
 */
let loadSeq = 0

function dimensionOf(): string {
  // 维度来自 1Hz 全量状态里的 gameplay.dimension（拿不到就当未知维度）
  const a = currentAgent.value
  const st = a ? store.states[a.name] : null
  // ★ P0-web：原来这里是 `(st?.gameplay as any)?.dimension` —— `as any` 只是为了绕开手抄类型的宽松。
  //   现在 `gameplay.dimension` 由契约生成（`string`），容错靠可选链，不再需要类型断言。
  return st?.gameplay?.dimension ?? 'unknown'
}

// ★ F-WEB-102（批次1，2026-11-06）：参数类型放宽为 `TerrainResponse | null`。
//   依据：`refreshTerrain()` 的声明返回就是 `Promise<TerrainResponse | null>`（agents.ts，无 agent 时 `return null`），
//   而本函数本来就在用 `!res?.ok` 处理 null —— 运行时语义早就容许 null，只是签名写窄了。
//   ★ WEB-007（批次2）：再增加可选的 `expected`，用于丢弃"属于别人/别的维度/过期"的响应。
export function decodeTerrain(
  res: TerrainResponse | null,
  expected?: { owner: string; dimension: string; seq: number },
) {
  // ★ 归属校验：迟到的响应不许覆盖当前视图
  if (expected) {
    const curOwner = currentAgent.value?.name ?? ''
    const curDim = dimensionOf()
    if (expected.seq !== loadSeq) {
      terrain.stats = '已丢弃过期地形响应（期间又发起了新的加载）'
      return null
    }
    if (expected.owner !== curOwner) {
      terrain.stats = `已丢弃 ${expected.owner} 的地形响应（当前是 ${curOwner || '未选择'}）`
      return null
    }
    if (expected.dimension !== curDim) {
      terrain.stats = `已丢弃 ${expected.dimension} 的地形响应（当前维度是 ${curDim}）`
      return null
    }
  }
  // ★ P0-web：`res.reason` 在生成类型里**只存在于 `ok:false` 分支**（判别联合），
  //   原来写 `res?.reason` 是靠"所有字段都可选"的手抄宽类型蒙过去的 —— 这里显式判别。
  if (!res || !res.ok) {
    // ★ 数据无效时**连旧网格一起清掉**，否则画面上留着上一张地图，看起来像"加载成功了"
    terrain.decoded = null
    terrain.owner = ''
    terrain.dimension = ''
    terrain.stats = (res && !res.ok ? res.reason : '') || '无数据'
    return null
  }
  // 类型上 `ok:true` 已保证 origin/pos/types 存在，运行时仍再挡一次：
  //   契约是"服务端照做"的承诺，不是保证；缺字段时给可见错误，而不是让 Int32Array 抛 RangeError。
  //   ★ 注意：这层判断在生成类型下是"恒假"的一支，**故意保留** —— 它挡的是服务端漂移，
  //     而不是类型问题；删掉它等于用类型系统替代运行时校验（WEB-01 的同型错误）。
  if (!res.origin || !res.pos || !res.types) {
    terrain.decoded = null
    terrain.owner = ''
    terrain.dimension = ''
    terrain.stats = '地形应答缺 origin/pos/types（契约漂移）'
    return null
  }
  const [ox, oy, oz] = res.origin
  // W15：契约漂移时给出可见错误，而不是让 new Int32Array 抛 RangeError（旧图留在屏幕上）
  // ★ P0-web：`dtype` 现在由契约生成（`'int16' | 'int32'`），不再是 `(res as any).dtype`。
  const dtype = res.dtype === 'int32' ? 4 : 2
  const posBytes = b64ToBytes(res.pos)
  const typesBytes = b64ToBytes(res.types)
  if (posBytes.byteLength % (dtype * 3) !== 0) {
    terrain.decoded = null
    terrain.stats = `地形数据损坏：pos 长度 ${posBytes.byteLength} 不是 ${dtype * 3} 的整数倍`
    return null
  }
  if (typesBytes.length < Math.floor(posBytes.byteLength / dtype / 3)) {
    terrain.decoded = null
    terrain.stats = `地形数据损坏：types 只有 ${typesBytes.length} 个，少于面数`
    return null
  }
  // 后端按坐标跨度选宽度：跨度 < 32760 用 int16，否则 int32
  const i16 =
    res.dtype === 'int32'
      ? new Int32Array(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength / 4)
      : new Int16Array(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength / 2)
  /**
   * ★ WEB-09（低）：`types` **原来被解码两次**。
   *   上面 `typesBytes` 已经 `b64ToBytes(res.types)` 过一遍（还用它校验了数量），
   *   这里又调一次 `b64ToBytes(res.types)` —— 等于把同一段 base64 解两遍、
   *   多分配一整块 `Uint8Array`（大地形时是几十 MB 级的纯浪费）。
   *   现在直接复用 `typesBytes`。
   */
  const types = typesBytes
  const count = Math.min(res.count || 0, Math.floor(i16.length / 3))

  const x = new Float32Array(count)
  const y = new Float32Array(count)
  const z = new Float32Array(count)
  const t = new Uint8Array(count)
  for (let i = 0; i < count; i++) {
    x[i] = i16[i * 3] + ox
    y[i] = i16[i * 3 + 1] + oy
    z[i] = i16[i * 3 + 2] + oz
    t[i] = types[i] ?? 0   // W15：缺失类型码按"实心"兜底，且上面已校验数量
  }

  /**
   * ★ WEB-09（低）：bbox 缺失时**不要** `Math.min(...x)`。
   *   `Math.min(...Float32Array)` 会把整个数组**展开成实参**：几万个面就会
   *   触发"Maximum call stack size exceeded"（或至少极慢）。这里改一次 `for` 求 min/max，
   *   顺便把 `multi`（列数）与 bbox 合并到同一趟循环里 —— 少一遍全量遍历。
   *   `multi` 也改成**数值键**（`x * 1e7 + z` 这类整数），不再每面拼一个字符串
   *   （原来 count 万级时会产生成几万个临时字符串，GC 压力明显）。
   */
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity
  for (let i = 0; i < count; i++) {
    const vx = x[i], vy = y[i], vz = z[i]
    if (vx < x0) x0 = vx
    if (vx > x1) x1 = vx
    if (vy < y0) y0 = vy
    if (vy > y1) y1 = vy
    if (vz < z0) z0 = vz
    if (vz > z1) z1 = vz
  }
  const bbox = res.bbox || (count
    ? { x0, x1, z0, z1, y0, y1 }
    : { x0: 0, x1: 0, z0: 0, z1: 0, y0: 0, y1: 0 })

  terrain.decoded = { x, y, z, t, count, bbox, fails: res.fails || [] }
  // ★ WEB-007：记下这份数据的归属（画布/诊断可据此断言"显示的是谁的哪个世界"）
  terrain.owner = currentAgent.value?.name ?? ''
  terrain.dimension = dimensionOf()
  terrain.yMin = bbox.y0
  terrain.yMax = bbox.y1

  // 列数：数值键（x 与 floor(z)），避免每面一个字符串
  const multi = new Set<number>()
  for (let i = 0; i < count; i++) multi.add((x[i] | 0) * 1000003 + (Math.floor(z[i]) | 0))
  terrain.stats = `${count.toLocaleString()} 面 · ${multi.size.toLocaleString()} 列 · y ${bbox.y0}~${bbox.y1} · lod ${res.lod ?? 1} · ${res.ms ?? '?'}ms`
  return terrain.decoded
}

export async function loadTerrain() {
  const a = currentAgent.value
  if (!a) return null
  // ★ WEB-007：请求发出时就锁定"这次是为谁、哪个维度、第几次"
  const expected = { owner: a.name, dimension: dimensionOf(), seq: ++loadSeq }
  const res = await refreshTerrain({
    mode: terrain.mode,
    radius: terrain.radius,
    lod: terrain.lod,
  })
  // W15：解码异常必须变成可见错误（原来会以未处理拒绝逃出去，画面停在旧图）
  try {
    return decodeTerrain(res, expected)
  } catch (e: any) {
    terrain.decoded = null
    terrain.stats = '地形解码失败：' + (e?.message || String(e))
    return null
  }
}

/** 切 agent / 换维度时，旧地形立即失效（别让上一个 bot 或上一个世界的图留在屏幕上）。 */
watch(
  () => [currentAgent.value?.name ?? '', dimensionOf()].join('|'),
  () => {
    if (!terrain.decoded) return
    terrain.decoded = null
    terrain.owner = ''
    terrain.dimension = ''
    terrain.stats = '已切换 bot / 维度：旧地形已清空，请重新加载'
    loadSeq++   // 让还在路上的旧请求全部作废
  },
)

export const canLoad = computed(() => !!currentAgent.value?.in_game)
