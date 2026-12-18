<script setup lang="ts">
/**
 * 流程图渲染：按解析出的节点与边做分层布局，输出内联 SVG。
 * 只读取结构化数据，不拼接 HTML。
 */
import { computed } from 'vue'
import { layoutFlowchart, type FlowchartBlock, type MarkdownBlock } from '../../lib/markdown'

const props = defineProps<{ block: MarkdownBlock }>()

/** 非流程图块按空图渲染，保证组件在联合类型下调用安全。 */
const flow = computed<FlowchartBlock>(() =>
  props.block.kind === 'flowchart' ? props.block : { kind: 'flowchart', direction: 'TD', nodes: [], edges: [] },
)

const layout = computed(() => layoutFlowchart(flow.value))

/** 菱形节点的四点坐标。 */
function diamondPoints(x: number, y: number, w: number, h: number): string {
  return `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`
}
</script>

<template>
  <figure class="md-flow" :class="`is-${flow.direction.toLowerCase()}`">
    <svg
      v-if="flow.nodes.length > 0"
      :viewBox="`0 0 ${layout.width} ${layout.height}`"
      :width="layout.width"
      :height="layout.height"
      role="img"
      :aria-label="`流程图（${layout.nodes.length} 个节点）`"
    >
      <g v-for="edge in layout.edges" :key="`${edge.from}->${edge.to}`" class="md-flow-edge">
        <line :x1="edge.x1" :y1="edge.y1" :x2="edge.x2" :y2="edge.y2" marker-end="url(#md-flow-arrow)" />
        <text v-if="edge.label" :x="(edge.x1 + edge.x2) / 2" :y="(edge.y1 + edge.y2) / 2 - 6" text-anchor="middle">{{ edge.label }}</text>
      </g>
      <defs>
        <marker id="md-flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M1 1L9 5L1 9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
        </marker>
      </defs>
      <g v-for="node in layout.nodes" :key="node.id" class="md-flow-node">
        <polygon
          v-if="node.shape === 'diamond'"
          :points="diamondPoints(node.x, node.y, node.w, node.h)"
        />
        <rect
          v-else
          :x="node.x"
          :y="node.y"
          :width="node.w"
          :height="node.h"
          :rx="node.shape === 'round' ? node.h / 2 : 8"
        />
        <text :x="node.x + node.w / 2" :y="node.y + node.h / 2" text-anchor="middle" dominant-baseline="central">{{ node.label }}</text>
      </g>
    </svg>
  </figure>
</template>

<style scoped>
.md-flow { display: block; margin: 10px 0; overflow-x: auto; color: var(--color-ink-1); }
.md-flow svg { max-width: 100%; height: auto; }
.md-flow-node rect, .md-flow-node polygon { fill: var(--color-surface-1); stroke: var(--color-stroke-2); stroke-width: 1; }
.md-flow-node text { fill: var(--color-ink-1); font-family: var(--font-sans); font-size: 12px; }
.md-flow-edge line { stroke: var(--color-stroke-2); stroke-width: 1.2; color: var(--color-stroke-2); }
.md-flow-edge text { fill: var(--color-ink-3); font-family: var(--font-sans); font-size: 11px; }
</style>
