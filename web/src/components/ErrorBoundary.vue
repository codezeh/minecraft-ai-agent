<script setup lang="ts">
/**
 * ★ WEB-01（高）：**局部错误边界** —— 一条脏数据只许弄坏它所在的那一块，不许整页白屏。
 *
 * 缺陷原貌：全站**没有**任何错误边界。模板里一句 `e.kind.startsWith(...)` 抛 `TypeError`，
 *   Vue 就会把出错组件的整棵子树卸载 ⇒ 用户看到的是**空白页**（比报错更糟：像"没有数据"）。
 *
 * 这里用 `onErrorCaptured` 把子树的渲染/生命周期错误就地接住：
 *   · 显示"这一块坏了 + 原因 + 重试"，而不是连导航栏一起消失；
 *   · 返回 `false` ⇒ **停止向上冒泡**（否则会一路抛到 `app.config.errorHandler` 并连带卸载上层）。
 *
 * 注意：边界接住的是**渲染期**同步错误（`setup`/模板/生命周期）。异步 `await` 之后抛的异常
 *   不会走这里，那些必须在各自的 `try/catch` 里处理（store 层的 loader 本来就不抛）。
 */
import { onErrorCaptured, ref } from 'vue'

const failed = ref(false)
const message = ref('')
const detail = ref('')
const info = ref('')

onErrorCaptured((err: unknown, _instance, hookInfo) => {
  const e = err instanceof Error ? err : new Error(String(err))
  failed.value = true
  // 只展示第一行：堆栈留给控制台，界面上给"能看懂的一句"
  message.value = (e.message || String(err) || '未知错误').split('\n')[0]
  detail.value = import.meta.env.DEV ? (e.stack || '') : ''
  info.value = String(hookInfo || '')
  // 仍然打到控制台：面板上显示的只是"这一块坏了"，排查要能拿到完整堆栈
  console.error('[ErrorBoundary] 组件渲染失败（已就地接住）', err)
  return false
})

/** 重试：清掉错误态让子树重新挂载（数据问题没修好的话会再次落到这里，那是如实反馈）。 */
function retry() {
  failed.value = false
  message.value = ''
  detail.value = ''
  info.value = ''
}
</script>

<template>
  <div v-if="failed" class="boundary">
    <div class="box">
      <div class="title">这块面板渲染失败了</div>
      <div class="msg mono">{{ message }}</div>
      <div class="meta faint">
        已就地接住：其它页面/导航仍然可用（不是整页崩溃）。
        <template v-if="info"> 触发点：<code>{{ info }}</code></template>
      </div>
      <pre v-if="detail" class="stack scroll">{{ detail }}</pre>
      <div class="acts">
        <button class="mini" @click="retry()">重试</button>
      </div>
    </div>
  </div>
  <slot v-else />
</template>

<style scoped>
.boundary { display: flex; align-items: flex-start; justify-content: center; height: 100%; padding: var(--gap); overflow: auto; }
.box {
  max-width: 720px; width: 100%;
  display: flex; flex-direction: column; gap: 8px;
  padding: 14px 16px; border-radius: var(--radius);
  background: #261212; border: 1px solid #4a2a2a; color: #ffb4ae;
}
.title { font-size: 13px; font-weight: 600; }
.msg { font-size: 12px; word-break: break-word; }
.meta { font-size: 11px; line-height: 1.6; color: var(--fg-dim); }
.meta code { background: var(--bg-hover); padding: 0 3px; border-radius: 3px; }
.stack {
  margin: 0; padding: 8px; max-height: 220px; overflow: auto;
  font-size: 10px; line-height: 1.5; white-space: pre-wrap;
  background: var(--bg); border: 1px solid var(--border-soft); border-radius: 6px; color: var(--fg-dim);
}
.acts { display: flex; gap: 8px; }
</style>
