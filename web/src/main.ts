import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router'
import { initStore } from './stores/agents'
import { initDiag } from './stores/diag'
import './styles/tokens.css'

initStore()
initDiag()

const app = createApp(App)

/**
 * ★ WEB-01（高）：**兜底错误处理**。原来 `createApp(App).use(router).mount('#app')` 一行，
 *   全站没有 `errorHandler`、也没有 `onErrorCaptured` 边界 ⇒ 任何一处渲染期 `TypeError`
 *   都会走 Vue 默认行为（打一条 warning、卸载出错子树），用户侧表现为整页/整块白屏。
 *
 * 分工（两层，别混）：
 *   · `components/ErrorBoundary.vue` + `onErrorCaptured`：**局部**边界，在出错的那一块就地显示，
 *     接住后返回 `false` 不再冒泡 —— 用户仍然能用导航去别的页面；
 *   · 这个 `app.config.errorHandler`：**最后一道**兜底。走到这里说明错误逃出了所有局部边界
 *     （例如导航守卫、根组件自身、或没有套边界的子树），此时至少要做到：
 *     ① 完整打到控制台（不吞堆栈）；② 计数并留一条可在诊断页看到的时间线；③ 不假装成功。
 */
const errorLog: { at: number; message: string; info: string }[] = []
/** 最近一次未捕获的组件错误（诊断/排障用；不参与任何业务判断）。 */
export function lastAppError(): { at: number; message: string; info: string } | null {
  return errorLog.length ? errorLog[errorLog.length - 1] : null
}

app.config.errorHandler = (err, _instance, info) => {
  const e = err instanceof Error ? err : new Error(String(err))
  const entry = { at: Date.now(), message: e.message || String(err), info: String(info || '') }
  errorLog.push(entry)
  if (errorLog.length > 50) errorLog.shift() // 只留最近 50 条：这是排障线索，不是数据源
  // 打完整错误（含堆栈）：错误处理器的职责是把问题**暴露**出来，不是把它变成静默
  console.error('[app.config.errorHandler] 未捕获的组件错误', { info: entry.info, error: err })
}

app.config.warnHandler = (msg, _instance, trace) => {
  // 开发期才吵：Vue 的 warning 在生产里没有价值，但被吞掉同样会让人以为"没问题"
  if (import.meta.env.DEV) console.warn('[vue warn]', msg, trace)
}

app.use(router).mount('#app')
