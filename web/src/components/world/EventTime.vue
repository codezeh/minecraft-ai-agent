<script setup lang="ts">
/**
 * ★ WEB-07（低）：**时间列单独一个组件**，只订阅共享 1 Hz 时钟。
 *
 * 缺陷原貌：`EventsPanel.vue:84` 的事件行里直接算 `fmtAgo(e.at, clock.now)`。
 *   `clock.now` 每秒变一次 ⇒ 整个 `v-for` 列表（可达上千行）每秒全量重算/重渲染，
 *   而这只是为了刷新"3 分钟前"这种文案。
 *
 * 修法：把这一个单元格拆成叶子组件。Vue 的更新粒度是**组件**，
 *   所以每秒只有这些 `<EventTime>` 叶子重渲染，行结构（kind/who/存档/payload）一行都不动。
 *   配合 `world.ts` 里的 `payloadText` 预计算，长列表的开销从"每秒 O(n) 次 JSON 序列化"
 *   降到"每秒 n 次纯文本取值"（且只在可见行上）。
 */
import { computed } from 'vue'
import { clock } from '../../stores/clock'
import { fmtTime, fmtAgo } from '../../api/time'

const props = defineProps<{ at: number; id?: string }>()

const abs = computed(() => fmtTime(props.at))
const ago = computed(() => fmtAgo(props.at, clock.now))
</script>

<template>
  <span class="t" :title="id || ''">{{ abs }}<i class="faint"> · {{ ago }}</i></span>
</template>

<style scoped>
.t { font-size: 11px; }
.t i { font-style: normal; }
</style>
