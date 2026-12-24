<script setup lang="ts">
import { onMounted, ref } from 'vue'
import ModelSetup from './components/settings/ModelSetup.vue'
import DesktopUpdateDialog from './components/settings/DesktopUpdateDialog.vue'
import { desktop } from './lib/desktop'
import WorkbenchShell from './components/WorkbenchShell.vue'
import SwarmParticles from './components/ui/SwarmParticles.vue'
import { useWorkbench } from './stores/workbench'
import { useWorkspace } from './stores/workspace'

const wb = useWorkbench()
const ws = useWorkspace()
const setup = ref(desktop && new URLSearchParams(location.search).get('desktop') === 'setup')
function dismissSetup() {
  setup.value = false
  history.replaceState(null, '', '/?desktop=app')
}

onMounted(() => {
  void wb.init()
  void ws.init()
})
</script>

<template>
  <!-- 蜂群粒子背景层（fixed 全屏，内容层 .workbench z-10 之上不受影响） -->
  <SwarmParticles />
  <!-- 单一外壳：左栏工作区会话页、中间会话页、右栏插件；画布与集群是中间区视图 -->
  <WorkbenchShell />
  <ModelSetup v-if="setup" @close="dismissSetup" />
  <DesktopUpdateDialog v-if="desktop && !setup" />
</template>
