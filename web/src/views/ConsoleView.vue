<script setup lang="ts">
import StatusCard from '../components/StatusCard.vue'
// R4 t24：身份绑定入口（原来整套 identity-* 事件在面板里**零调用方**）
import IdentityPanel from '../components/IdentityPanel.vue'
import InventoryGrid from '../components/InventoryGrid.vue'
import ChatStream from '../components/ChatStream.vue'
import QuickCommands from '../components/QuickCommands.vue'
// t5：首页一键玩法「和 AI 队友一起过第一夜」（接单→执行中→结果 + 停止/重试都在一张卡里）
import FirstNightCard from '../components/FirstNightCard.vue'
import { store } from '../stores/agents'
import { reconnectNow } from '../api/socket'
</script>

<template>
  <div v-if="!store.agents.length" class="empty">
    <div class="panel box">
      <template v-if="!store.connected">
        <h2>未连接到 mindserver</h2>
        <p class="dim">
          面板没有连上控制端（正在重连）。断线期间不显示 agent 列表 ——
          空列表不代表"没有 agent"。
        </p>
        <button class="primary" @click="reconnectNow()">重试连接</button>
      </template>
      <template v-else>
        <h2>还没有 agent</h2>
        <p class="dim">
          mindserver 没报告任何 agent。检查 <code>settings.js</code> 里的 <code>profiles</code>，
          或去「配置」页创建一个。
        </p>
        <RouterLink to="/setup"><button class="primary">去配置</button></RouterLink>
      </template>
    </div>
  </div>

  <div v-else class="console">
    <aside class="left panel">
      <StatusCard />
      <div class="divider" />
      <IdentityPanel />
      <div class="divider" />
      <div class="panel-title">背包</div>
      <InventoryGrid />
    </aside>

    <section class="center panel">
      <ChatStream />
      <FirstNightCard />
      <QuickCommands />
    </section>
  </div>
</template>

<style scoped>
/* 2D 地形是废案，已移除；空出来的宽度给对话区 */
.console {
  display: grid;
  grid-template-columns: 340px minmax(420px, 1fr);
  gap: var(--gap);
  padding: var(--gap);
  height: 100%;
  min-height: 0;
}

.left, .center { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.divider { flex: none; height: 1px; background: var(--border-soft); }

.empty { display: grid; place-items: center; height: 100%; }
.box { padding: 28px 32px; max-width: 420px; text-align: center; }
.box h2 { margin-bottom: 8px; font-size: 15px; }
.box p { margin: 0 0 16px; font-size: 12px; line-height: 1.7; }
.box code { background: var(--bg-hover); padding: 1px 4px; border-radius: 3px; }

@media (max-width: 980px) {
  .console { grid-template-columns: 1fr; height: auto; overflow: auto; }
  .left, .center { max-height: 75vh; }
}
</style>
