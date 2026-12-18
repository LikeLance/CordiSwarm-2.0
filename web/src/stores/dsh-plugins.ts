/**
 * DSH 客户端插件宿主 store：把宿主的真实运行快照与装载阶段投影到 Vue 侧。
 *
 * 快照由 DshPluginHost 组件在装载就绪后订阅写入、卸载时清空；这里不发起任何 RPC，
 * 也不缓存宿主之外的插件状态。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { DshHostSnapshot, DshPluginStatus, LiveSlotNode } from '../lib/dsh-host';

/** 宿主装载阶段：空闲 / 装载中 / 未配置空态 / 就绪 / 真实失败。 */
export type DshHostPhase = 'idle' | 'loading' | 'unconfigured' | 'ready' | 'failed';

export const useDshPlugins = defineStore('dsh-plugins', () => {
  /** 宿主最近一次真实快照；未就绪时为 null。 */
  const snapshot = ref<DshHostSnapshot | null>(null);
  /** 装载阶段。 */
  const phase = ref<DshHostPhase>('idle');
  /** 当前配置的 DSH 检出根。 */
  const home = ref('');
  /** 装载期的真实错误（空态与就绪时为空串）。 */
  const loadError = ref('');

  /** 客户端插件（DSH 检出产物 + 宿主面板）。 */
  const plugins = computed<DshPluginStatus[]>(() => snapshot.value?.plugins ?? []);
  /** 实时 slot 声明台账。 */
  const slots = computed<LiveSlotNode[]>(() => snapshot.value?.slots ?? []);
  /** DSH 插件与宿主登记的设置卡命名空间。 */
  const settings = computed<string[]>(() => snapshot.value?.settings ?? []);
  /** 处于真实错误态的插件。 */
  const failures = computed<DshPluginStatus[]>(() => plugins.value.filter(plugin => plugin.state === 'failed'));
  /** 宿主最近一次真实错误（装载错误优先）。 */
  const error = computed<string>(() => loadError.value || snapshot.value?.error || '');
  /** 宿主是否已就绪。 */
  const running = computed<boolean>(() => snapshot.value !== null);

  /** 进入装载：清掉上一次的阶段与快照。 */
  function startLoad(): void {
    phase.value = 'loading';
    home.value = '';
    loadError.value = '';
    snapshot.value = null;
  }

  /**
   * 写入一次装载结果。
   * @param nextPhase - 装载阶段。
   * @param nextHome - 本次使用的 DSH 检出根。
   * @param message - 真实错误文本（空态与就绪时为空串）。
   */
  function settle(nextPhase: DshHostPhase, nextHome: string, message: string): void {
    phase.value = nextPhase;
    home.value = nextHome;
    loadError.value = message;
  }

  /**
   * 写入一次真实快照。
   * @param next - 宿主快照。
   */
  function apply(next: DshHostSnapshot): void {
    snapshot.value = next;
  }

  /** 宿主卸载后清空投影。 */
  function clear(): void {
    snapshot.value = null;
    phase.value = 'idle';
    home.value = '';
    loadError.value = '';
  }

  return { snapshot, phase, home, plugins, slots, settings, failures, error, running, startLoad, settle, apply, clear };
});
