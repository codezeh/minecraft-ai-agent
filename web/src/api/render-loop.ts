/**
 * ★ WEB-08 后半 / PERF-06：**脏标记按需渲染**的调度器（纯逻辑，不碰 DOM/WebGL）。
 *
 * 为什么单独一根文件：TerrainCanvas 里的渲染循环依赖 WebGL 上下文，**没法在 Node 里跑**，
 * 于是"静止时到底还画不画"这件事以前只能靠人眼看 GPU 曲线。把调度语义抽成这里的纯函数后，
 * 用假的 `requestAnimationFrame` 队列就能**逐帧断言**：
 *   · 没有变化时：一帧都不排、`render` 调用次数为 0；
 *   · 有变化时：合并成一次渲染（多次 requestRender 不会排多帧）；
 *   · 惯性未停（`update()` 返回 true）：自动续帧，停下即止；
 *   · 后台（`visible=false`）：不排帧，回前台补一帧。
 *
 * 语义约定：
 *   · `requestRender()` 幂等（已排过只标脏）；
 *   · 每帧先 `update()`（相机阻尼），再 `render()`；`update()` 返回 true ⇒ 继续下一帧。
 *
 * 纯 JS 可测性优先：`raf` / `caf` 都是注入的，默认用全局实现。
 */

export interface RenderLoopOptions {
  /** 真正的绘制（`renderer.render(scene, camera)`）。 */
  render: () => void
  /** 每帧的相机更新；返回 true 表示"还在动"（阻尼惯性未停），需要继续下一帧。 */
  update?: () => boolean
  /** 调度下一帧（默认 `requestAnimationFrame`；测试注入假实现）。 */
  raf?: (cb: () => void) => number
  /** 取消（默认 `cancelAnimationFrame`）。 */
  caf?: (handle: number) => void
  /** 是否可见（默认读 `document.visibilityState`；测试注入）。 */
  isVisible?: () => boolean
}

export interface RenderLoop {
  /** 请求渲染一帧（幂等）。 */
  requestRender: () => void
  /** 当前是否有待渲染的帧。 */
  isScheduled: () => boolean
  /** 手动跑一帧（测试用；正常由 raf 回调驱动）。 */
  tick: () => void
  /** 可见性变化时调用（不可见 ⇒ 不排帧；恢复 ⇒ 补一帧）。 */
  onVisibilityChange: () => void
  /** 停表并作废排队的帧（卸载时调用）。 */
  stop: () => void
  /** 已执行过的帧数（诊断/断言用，不代表"画了多少次"以外的语义）。 */
  frames: () => number
}

export function createRenderLoop(opts: RenderLoopOptions): RenderLoop {
  const raf = opts.raf ?? ((cb: () => void) => (globalThis.requestAnimationFrame
    ? globalThis.requestAnimationFrame(cb)
    : (setTimeout(cb, 16) as unknown as number)))
  const caf = opts.caf ?? ((h: number) => {
    if (globalThis.cancelAnimationFrame) globalThis.cancelAnimationFrame(h)
    else clearTimeout(h as unknown as ReturnType<typeof setTimeout>)
  })
  const visible = opts.isVisible ?? (() => document.visibilityState !== 'hidden')

  let handle = 0
  let scheduled = false
  let dirty = false
  let stopped = false
  let inUpdate = false
  let frameCount = 0

  function schedule() {
    if (scheduled || stopped) return
    if (!visible()) return          // 后台：不排帧（恢复可见时补）
    scheduled = true
    handle = raf(tick)
  }

  function requestRender() {
    dirty = true
    schedule()
  }

  function tick() {
    scheduled = false
    handle = 0
    if (stopped) return
    if (!visible()) return          // 期间切到后台：停下，等 onVisibilityChange 重启
    dirty = false
    let more = false
    inUpdate = true
    try {
      more = opts.update ? opts.update() === true : false
    } finally {
      inUpdate = false
    }
    frameCount += 1
    opts.render()
    // 惯性未停 或 期间又有新变更 ⇒ 继续；否则就此停住（不再空转）
    if (more || dirty) requestRender()
  }

  function onVisibilityChange() {
    if (!visible()) {
      // 不主动取消已排的帧（tick 里会自行 return）；但要清掉"已排"标记，
      // 否则回到前台时 schedule() 会以为还有帧在排队而不补。
      if (scheduled) { caf(handle); scheduled = false; handle = 0 }
      return
    }
    requestRender()
  }

  function stop() {
    stopped = true
    if (scheduled) { caf(handle); scheduled = false; handle = 0 }
  }

  return {
    requestRender,
    isScheduled: () => scheduled,
    tick,
    onVisibilityChange,
    stop,
    frames: () => frameCount,
  }
}
