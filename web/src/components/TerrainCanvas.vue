<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch } from 'vue'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { TYPE_META } from '../api/types'
import { createRenderLoop } from '../api/render-loop'

const props = defineProps<{
  data: {
    x: Float32Array
    y: Float32Array
    z: Float32Array
    t: Uint8Array
    count: number
    bbox: { x0: number; x1: number; z0: number; z1: number; y0: number; y1: number }
    fails: { x: number; y: number; z: number; hits: number }[]
  } | null
  showTypes: boolean[]
  yMin: number
  yMax: number
  topOnly: boolean
  showFails: boolean
  marker: { x: number; y: number; z: number } | null
}>()

const host = ref<HTMLDivElement | null>(null)

let renderer: THREE.WebGLRenderer | null = null
let scene: THREE.Scene | null = null
let camera: THREE.PerspectiveCamera | null = null
let controls: OrbitControls | null = null
let mesh: THREE.InstancedMesh | null = null
let failMesh: THREE.InstancedMesh | null = null
let markerGroup: THREE.Group | null = null
let resizeObs: ResizeObserver | null = null
let fittedFor = ''

const COLORS = new Map<number, THREE.Color>()
for (const k of Object.keys(TYPE_META)) COLORS.set(Number(k), new THREE.Color(TYPE_META[Number(k)].color))

function isVisible(i: number): boolean {
  const t = props.data!.t[i]
  if (!props.showTypes[t]) return false
  const y = props.data!.y[i]
  if (y < props.yMin || y > props.yMax) return false
  return true
}

/**
 * 每列最上层（"只看最上层"模式）；一次遍历建表，避免每次点击 O(n²)
 *
 * ★ WEB-08 后半（captain 追加）：键从**字符串**改成**数值**。
 *   原来 `d.x[i] + ',' + d.z[i]` 给**每个面**都拼一个临时字符串（几万面 = 几万个字符串 +
 *   几万次哈希），建表与每次重建都要重来一遍。现在用整数键（见 `colKey`）：
 *   零分配、哈希更快，且不会因为 `-0`/`12` 这类字符串化差异出现"同一列两个键"。
 */
const COL_BIAS = 33_554_432   // 2^25：把负坐标平移到非负
const COL_BASE = 67_108_864   // 2^26：单轴跨度
let topIndex: Map<number, number> | null = null

/** (x,z) → 唯一整数键（|x|,|z| < 2^25；地形数据是玩家周围局部，远超安全范围）。 */
function colKey(x: number, z: number): number {
  return (Math.floor(x) + COL_BIAS) * COL_BASE + (Math.floor(z) + COL_BIAS)
}

function buildTopIndex() {
  topIndex = new Map()
  const d = props.data
  if (!d) return
  for (let i = 0; i < d.count; i++) {
    const k = colKey(d.x[i], d.z[i])
    const cur = topIndex.get(k)
    if (cur === undefined || d.y[i] > d.y[cur]) topIndex.set(k, i)
  }
}

/**
 * ★ WEB-004（2026-11-06 深度检查）：**实例容量必须按需要扩**，不能"建好就不管"。
 *
 * 缺陷原貌：`failMesh` 在 onMounted 里按 `props.data?.fails.length || 1` 建。
 *   而地形页初始 `data=null` ⇒ 容量 = **1**；之后加载到 ≥2 个失败点时
 *   `rebuildFails()` 直接往 `setMatrixAt(1, …)` 写 —— **越过容量**，
 *   第二个矩阵全是 undefined（报告实测 count=2/capacity=1）。渲染出来的点位就是错的/缺失的。
 *
 * 修法：写入前先确保容量够；不够就**重建**（并释放旧的 geometry/material —— 见 WEB-005）。
 *   容量只增不减，避免"隐藏图层→再显示"时反复重建。
 */
/**
 * ★ WEB-20（低）：容量**不能塞进 three 对象的私有字段**。
 *
 * 缺陷原貌：`(next as any)._cap = …` / `(current as any)._cap` —— 把自定义字段挂到
 *   three 的实例上。风险有两条：① three 版本升级后 `instanceMatrix.count` 与 `_cap`
 *   可能不再同步（而代码恰好用 `_cap ?? instanceMatrix.count` 兜底，掩盖了不一致）；
 *   ② 这个字段会随对象一起被到处传递/序列化，属"私有字段污染"。
 *
 * 修法：模块级 `WeakMap<InstancedMesh, number>` —— 生命周期跟对象走，垃圾回收自动清理，
 *   不污染 three 对象，也不怕版本差异。
 */
const CAPACITY = new WeakMap<THREE.InstancedMesh, number>()

/** ★ WEB-20 配套：容量只在 WeakMap 里，没有就退回 three 自己的 `instanceMatrix.count`。 */
function capacityOf(m: THREE.InstancedMesh | null): number {
  if (!m) return 0
  return CAPACITY.get(m) ?? m.instanceMatrix?.count ?? 0
}

function ensureCapacity(
  current: THREE.InstancedMesh | null,
  needed: number,
  makeGeo: () => THREE.BufferGeometry,
  makeMat: () => THREE.Material,
): THREE.InstancedMesh {
  const cap = capacityOf(current)
  if (current && cap >= needed) return current
  if (current) {
    // ★ WEB-005：重建前把旧资源真的释放掉（不只是从场景移除）
    scene?.remove(current)
    current.geometry.dispose()
    ;(current.material as THREE.Material | undefined)?.dispose()
    current.dispose()
  }
  const next = new THREE.InstancedMesh(makeGeo(), makeMat(), Math.max(1, needed))
  next.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
  CAPACITY.set(next, Math.max(1, needed))   // ★ WEB-20：不再 `(next as any)._cap = …`
  next.count = 0
  scene?.add(next)
  return next
}

/**
 * ★ WEB-010（2026-11-06 深度检查）：实例矩阵/count 变了以后**必须重算包围球**。
 *
 * 缺陷原貌：只更新 `instanceMatrix` 与 `count`，`boundingSphere` 还是上一次的。
 *   Three 的视锥剔除用的是这个球 ⇒ 复用同容量 mesh 刷到别的坐标时，
 *   球还停在地图外 ⇒ **整张地图被判"在视野外"而不渲染**（报告实测：重算前 visible=false，重算后 true）。
 */
function refreshBounds(im: THREE.InstancedMesh) {
  im.computeBoundingSphere()
  im.computeBoundingBox?.()
}

/**
 * ★ WEB-08 后半（captain 追加）：实例重建**分帧**，不再一口气阻塞主线程。
 *
 * 缺陷原貌：`rebuildInstances()` 在一个同步 `for` 里遍历**全部**面（几万～几十万），
 *   每面做一次 `makeTranslation` + `setColorAt`。地形一大，这一帧就卡住主线程
 *   （页面冻结、输入无响应、连 rAF 都掉），而且每次切图层/改高度范围都要再来一次。
 *
 * 修法：按 `REBUILD_CHUNK` 面一批，每批用 `setTimeout(…, 0)` 让出主线程，
 *   批次之间可交互；每批结束请求一次渲染（看得见进度，而不是"一直白屏然后突然出现"）。
 *   **代号 `rebuildToken`** 保证：新一轮重建开始时，上一轮的剩余批次自动作废
 *   （否则会往新的 mesh 里写旧数据）。
 */
const REBUILD_CHUNK = 20_000
let rebuildToken = 0
/** 正在分帧重建中（诊断/断言用）。 */
let rebuildPending = 0

function rebuildInstances() {
  const d = props.data
  if (!mesh) return
  const token = ++rebuildToken
  rebuildPending = 0
  if (!d) {
    mesh.count = 0
    refreshBounds(mesh)
    requestRender()
    return
  }
  const target = ensureCapacity(
    mesh, d.count,
    () => new THREE.BoxGeometry(1, 1, 1),
    () => new THREE.MeshLambertMaterial({ color: 0xffffff }),
  )
  mesh = target

  const m = new THREE.Matrix4()
  const color = new THREE.Color()
  const span = Math.max(1, d.bbox.y1 - d.bbox.y0)
  let n = 0
  let i = 0

  const step = () => {
    if (token !== rebuildToken) return   // 被新一轮取代 ⇒ 丢弃剩余批次
    const end = Math.min(d.count, i + REBUILD_CHUNK)
    for (; i < end; i++) {
      if (!isVisible(i)) continue
      if (props.topOnly && topIndex && topIndex.get(colKey(d.x[i], d.z[i])) !== i) continue
      // 方块本体占 [x, x+1]，几何中心在 +0.5
      m.makeTranslation(d.x[i] + 0.5, d.y[i] + 0.5, d.z[i] + 0.5)
      target.setMatrixAt(n, m)
      // 按高度做一点明暗，否则整片同色看不出起伏
      const base = COLORS.get(d.t[i]) || color.set('#888888')
      const k2 = 0.72 + 0.38 * ((d.y[i] - d.bbox.y0) / span)
      color.copy(base).multiplyScalar(k2)
      target.setColorAt(n, color)
      n++
    }
    if (i < d.count) {
      // 还有剩余：先把这一批显示出来，再让出一帧
      target.count = n
      target.instanceMatrix.needsUpdate = true
      if (target.instanceColor) target.instanceColor.needsUpdate = true
      refreshBounds(target)
      requestRender()
      rebuildPending = 1
      setTimeout(step, 0)
      return
    }
    target.count = n
    target.instanceMatrix.needsUpdate = true
    if (target.instanceColor) target.instanceColor.needsUpdate = true
    refreshBounds(target)      // ★ WEB-010
    rebuildPending = 0
    requestRender()
  }
  step()   // 第一批同步执行：小地图立刻可见，大地图最多卡一个 chunk
}

function rebuildFails() {
  const d = props.data
  if (!failMesh) return
  if (!d || !props.showFails || !d.fails.length) {
    failMesh.count = 0
    refreshBounds(failMesh)   // ★ WEB-010：清空也要让包围球跟上
    return
  }
  // ★ WEB-004：先按实际失败点数量确保容量
  failMesh = ensureCapacity(
    failMesh, d.fails.length,
    () => new THREE.SphereGeometry(1, 12, 8),
    () => new THREE.MeshBasicMaterial({ color: 0xff4444, transparent: true, opacity: 0.65 }),
  )
  const m = new THREE.Matrix4()
  const q = new THREE.Quaternion()
  const s = new THREE.Vector3()
  const p = new THREE.Vector3()
  let n = 0
  for (const f of d.fails) {
    const scale = 0.4 + Math.min(2.4, Math.sqrt(f.hits || 1) * 0.5)
    s.set(scale, scale, scale)
    p.set(f.x + 0.5, f.y + 0.5, f.z + 0.5)
    m.compose(p, q, s)
    failMesh.setMatrixAt(n++, m)
  }
  failMesh.count = n
  failMesh.instanceMatrix.needsUpdate = true
  refreshBounds(failMesh)   // ★ WEB-010
}

/**
 * ★ WEB-005（2026-11-06 深度检查）：位置标记**只建一次**，之后只改 position。
 *
 * 缺陷原貌：`rebuildMarker()` 每次（位置 1Hz 推送）都 `markerGroup.clear()` +
 *   新建 3 个 Mesh（球/杆/环），旧的 geometry/material **从未 dispose**
 *   —— 报告实测：两轮后 3 个旧对象脱离场景，本应 6 次 dispose 实际 0 次。
 *   长时间开着地形页就是持续泄漏渲染资源（显存增长 + 掉帧）。
 *
 * 修法：第一次调用时建好三个对象并挂上；之后仅更新坐标。卸载时统一释放。
 */
let markerBuilt = false

function rebuildMarker() {
  if (!markerGroup || !camera) return
  if (!markerBuilt) {
    const body = new THREE.Mesh(
      new THREE.SphereGeometry(0.9, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
    )
    body.name = 'marker-body'
    markerGroup.add(body)

    // 一根竖杆，便于在密集地形里找到她
    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08, 0.08, 14, 6),
      new THREE.MeshBasicMaterial({ color: 0x58a6ff, transparent: true, opacity: 0.85 }),
    )
    pole.name = 'marker-pole'
    markerGroup.add(pole)

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(1.4, 1.9, 24),
      new THREE.MeshBasicMaterial({ color: 0x58a6ff, side: THREE.DoubleSide, transparent: true, opacity: 0.7 }),
    )
    ring.name = 'marker-ring'
    ring.rotation.x = -Math.PI / 2
    markerGroup.add(ring)
    markerBuilt = true
  }
  const mk = props.marker
  const body = markerGroup.getObjectByName('marker-body')
  const pole = markerGroup.getObjectByName('marker-pole')
  const ring = markerGroup.getObjectByName('marker-ring')
  if (!body || !pole || !ring) return
  // 没有位置就藏起来（而不是留在地图原点）
  markerGroup.visible = !!mk
  if (!mk) return
  body.position.set(mk.x, mk.y + 1.6, mk.z)
  pole.position.set(mk.x, mk.y + 8, mk.z)
  ring.position.set(mk.x, mk.y + 0.06, mk.z)
}

/** 释放一群对象的 geometry/material（卸载/重建时用）。 */
function disposeGroup(g: THREE.Group | null) {
  if (!g) return
  g.traverse((o: any) => {
    o?.geometry?.dispose?.()
    const mat = o?.material
    if (Array.isArray(mat)) mat.forEach((x) => x?.dispose?.())
    else mat?.dispose?.()
  })
  g.clear()
}

function fitCamera(force = false) {
  const d = props.data
  if (!camera || !controls || !d) return
  const key = `${d.bbox.x0},${d.bbox.x1},${d.bbox.z0},${d.bbox.z1}`
  if (!force && key === fittedFor) return
  fittedFor = key

  const b = d.bbox
  const cx = (b.x0 + b.x1) / 2
  const cz = (b.z0 + b.z1) / 2
  const cy = (b.y0 + b.y1) / 2
  const span = Math.max(b.x1 - b.x0, b.z1 - b.z0, 24)
  const dist = span * 1.15

  camera.position.set(cx + dist * 0.55, cy + dist * 0.75, cz + dist * 0.55)
  camera.near = 1
  camera.far = dist * 20
  camera.updateProjectionMatrix()
  controls.target.set(cx, cy, cz)
  // ★ 按需渲染：相机被程序改动后显式请求一帧（change 事件也会触发，幂等）
  controls.update()
  requestRender()
}

function resetView() {
  fittedFor = ''
  fitCamera(true)
}

/**
 * ★ WEB-08 后半 / PERF-06：**按需渲染（脏标记）**，调度语义在 `api/render-loop.ts`（纯逻辑、可单测）。
 *
 * 缺陷原貌（WEB-08 修完"注册成对"之后剩下的那一半）：`loop()` 无条件每帧
 *   `requestAnimationFrame` + `controls.update()` + `renderer.render()` ——
 *   只要页面在前台就**永远 60fps**，哪怕相机一动不动、数据一秒没变。
 *   地形页常常是"加载完看一会儿"，静止时这 60fps 是纯烧 GPU/电。
 *
 * 修法：只有真的"变了"才画一帧：
 *   · `requestRender()` 置脏并按需排一帧（已排过就不重复排 —— 多次变更合并成一次）；
 *   · 相机交互：`OrbitControls` 的 `change` 事件 → `requestRender()`；
 *   · 阻尼惯性：`controls.update()` 返回 `true` 表示"还在动" ⇒ 继续排下一帧；
 *   · 数据/尺寸/图层变化：各自已有的 watch 里都会 `requestRender()`。
 *   `inUpdate` 守卫用来避免"update() 内部派发 change → 又请求渲染"的自激循环。
 *
 * ★ 为什么抽到 `render-loop.ts`：WebGL 上下文在 Node 里跑不起来，
 *   调度语义只有抽出来才能用假 rAF 逐帧断言（见 docs/audit-r11/fix-web-rest.md §证据）。
 */
const renderLoop = createRenderLoop({
  render: () => { if (renderer && scene && camera) renderer.render(scene, camera) },
  update: () => controls?.update() === true,
  isVisible: () => document.visibilityState !== 'hidden',
})

/** 请求渲染一帧（幂等）。 */
function requestRender() { renderLoop.requestRender() }

/** 可见性变化：交给调度器（后台不排帧，回前台补一帧）。 */
function onVisibility() { renderLoop.onVisibilityChange() }

/**
 * 相机被用户/程序改动 ⇒ 请求一帧（按需渲染入口）。
 * 注：`controls.update()` 内部派发的 change 也会走到这里 —— 那只是一次幂等的
 * `requestRender()`（已排过帧就只标脏），不会造成自激：真正决定续帧的是 update() 的返回值。
 */
function onControlsChange() {
  requestRender()
}

function sizeToHost() {
  const el = host.value
  if (!el || !renderer || !camera) return
  const w = el.clientWidth || 1
  const h = el.clientHeight || 1
  renderer.setSize(w, h, false)
  camera.aspect = w / h
  camera.updateProjectionMatrix()
  requestRender()   // ★ 按需渲染：尺寸变了才画一帧（原来靠 60fps 常驻循环顺带画）
}

onMounted(() => {
  const el = host.value
  if (!el) return

  scene = new THREE.Scene()
  scene.background = new THREE.Color('#0d1117')
  scene.fog = new THREE.Fog('#0d1117', 400, 1400)

  camera = new THREE.PerspectiveCamera(55, 1, 1, 4000)

  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  el.appendChild(renderer.domElement)

  controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.08
  controls.maxPolarAngle = Math.PI * 0.495
  controls.screenSpacePanning = false

  scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.15))
  const dir = new THREE.DirectionalLight(0xffffff, 0.75)
  dir.position.set(1, 2, 0.6)
  scene.add(dir)

  // 面实例：所有可站立面共用一份几何
  // ★ WEB-004：容量按**实际需要**建（含失败点），并统一走 ensureCapacity 扩容。
  mesh = ensureCapacity(
    null, props.data?.count || 1,
    () => new THREE.BoxGeometry(1, 1, 1),
    () => new THREE.MeshLambertMaterial({ color: 0xffffff }),
  )
  mesh.count = 0

  // 失败点
  failMesh = ensureCapacity(
    null, props.data?.fails?.length || 1,
    () => new THREE.SphereGeometry(1, 12, 8),
    () => new THREE.MeshBasicMaterial({ color: 0xff4444, transparent: true, opacity: 0.65 }),
  )
  failMesh.count = 0
  failMesh.visible = true

  markerGroup = new THREE.Group()
  scene.add(markerGroup)

  sizeToHost()
  resizeObs = new ResizeObserver(sizeToHost)
  resizeObs.observe(el)

  /**
   * ★ WEB-08 / PERF-06（r6 W13 的**回归**）：这一行 `addEventListener` 原来**整行缺失**。
   *
   * 缺陷原貌：`onVisibility` 定义了、`onBeforeUnmount` 里也 `removeEventListener` 了、
   *   `loop()` 里还有 `if (!visible)` 判断 —— 唯独**注册那一行没有**。
   *   后果：`visible` 恒为 `true` ⇒ 页面切到后台/最小化/Tab 隐藏时
   *   `requestAnimationFrame` 仍然每帧跑满 60fps，`controls.update()` + `renderer.render()`
   *   照常烧 GPU 与电量（这就是 PERF-06 的性能视角：同一处代码，一次改完）。
   *
   * 修法：注册与反注册**成对**（卸载在 `onBeforeUnmount`），并把初始值按当前可见性对齐 ——
   *   否则"挂载时就在后台"（后台标签页恢复、或先渲染后切页）仍会先跑一段白烧的 rAF。
   *   可见性变化时调度器自己会重新拉起（`render-loop.ts` 的 `onVisibilityChange`）。
   *   注：初始可见性由调度器自己读（`isVisible: () => document.visibilityState !== 'hidden'`），
   *   所以"挂载时就在后台"也不会排帧。
   */
  document.addEventListener('visibilitychange', onVisibility)

  /**
   * ★ WEB-08 后半：相机交互也要驱动渲染（按需渲染的入口之一）。
   * `change` 在用户拖拽/缩放/平移后派发；`requestRender()` 幂等，重复触发只算一次。
   * 卸载时成对移除（见 onBeforeUnmount）。
   */
  controls.addEventListener('change', onControlsChange)

  if (props.data) {
    buildTopIndex()
    rebuildInstances()
    rebuildFails()
    fitCamera()
  }
  rebuildMarker()
  requestRender()   // 首帧（原来是 loop() 无条件跑满 60fps）
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibility)
  controls?.removeEventListener('change', onControlsChange)
  // ★ WEB-08 后半：让还在排队的分帧重建批次作废（否则会往已释放的 mesh 写数据）
  rebuildToken += 1
  rebuildPending = 0
  renderLoop.stop()          // 停掉按需渲染调度（含已排队的帧）
  resizeObs?.disconnect()
  controls?.dispose()
  mesh?.geometry.dispose()
  ;(mesh?.material as THREE.Material | undefined)?.dispose()
  mesh?.dispose()
  failMesh?.geometry.dispose()
  ;(failMesh?.material as THREE.Material | undefined)?.dispose()
  failMesh?.dispose()
  // ★ WEB-005：标记那三个对象的 geometry/material 也要释放（原来只置空引用）
  disposeGroup(markerGroup)
  markerBuilt = false
  if (renderer) {
    renderer.dispose()
    renderer.domElement.remove()
  }
  scene = null
  camera = null
  controls = null
  mesh = null
  failMesh = null
  markerGroup = null
  renderer = null
})

watch(
  () => props.data,
  () => {
    if (!scene) return
    buildTopIndex()
    // ★ WEB-004：扩容与重建统一由 rebuildInstances/rebuildFails 里的 ensureCapacity 负责
    //   （原来这里手写一份"按容量重建"的克隆逻辑，两处判据已经不一致）
    rebuildInstances()
    rebuildFails()
    fitCamera()
    rebuildMarker()
  },
)

watch(
  () => [props.showTypes.join(','), props.yMin, props.yMax, props.topOnly],
  () => rebuildInstances(),
)
watch(() => props.showFails, () => { rebuildFails(); requestRender() })
watch(() => props.marker, () => { rebuildMarker(); requestRender() }, { deep: true })

defineExpose({ resetView })
</script>

<template>
  <div ref="host" class="terrain-host">
    <div v-if="!data" class="placeholder faint">
      <div>还没有地形数据</div>
      <div class="sub">点右上角「加载」——按需从 terrain3d.db 拉取，不进 1 Hz 状态流</div>
    </div>
  </div>
</template>

<style scoped>
.terrain-host { position: relative; width: 100%; height: 100%; overflow: hidden; }
.terrain-host :deep(canvas) { display: block; }
.placeholder {
  position: absolute; inset: 0;
  display: grid; place-content: center; gap: 6px; text-align: center;
  font-size: 13px; pointer-events: none;
}
.placeholder .sub { font-size: 11px; }
</style>
