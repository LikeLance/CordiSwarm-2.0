/** 底栏统计行：真实字段齐全时两枚胶囊都渲染，供应商未回用量时只渲染计数与速度。 */

import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ConversationStats from '../ui/ConversationStats.vue';
import type { SessionStatsView } from '../../stores/workspace';

function stats(overrides: Partial<SessionStatsView> = {}): SessionStatsView {
  return {
    sessionId: 'sess-1',
    turns: 3,
    steps: 65,
    promptTokens: 6_800_000,
    completionTokens: 40_000,
    cachedTokens: 6_700_000,
    llmMs: 60_000,
    tokensPerSecond: 79,
    cacheHitRate: 0.99,
    updatedAt: '2026-09-15T10:00:00.000Z',
    ...overrides,
  };
}

describe('ConversationStats', () => {
  it('renders counts, speed, total tokens and cache hit from real provider usage', () => {
    const wrapper = mount(ConversationStats, { props: { stats: stats() } });

    expect(wrapper.text()).toContain('3 轮 65 步');
    expect(wrapper.text()).toContain('79 tok/s');
    expect(wrapper.text()).toContain('6.8M tok');
    expect(wrapper.text()).toContain('缓存命中 99%');
    expect(wrapper.findAll('.cs-stats-pill')).toHaveLength(2);
  });

  it('keeps only the count pill when the provider reported no tokens', () => {
    const wrapper = mount(ConversationStats, {
      props: { stats: stats({ steps: 1, promptTokens: 0, completionTokens: 0, cachedTokens: 0, llmMs: 0, tokensPerSecond: 0, cacheHitRate: 0 }) },
    });

    expect(wrapper.text()).toContain('3 轮 1 步');
    expect(wrapper.findAll('.cs-stats-pill')).toHaveLength(1);
  });

  it('renders nothing without stats', () => {
    const wrapper = mount(ConversationStats, { props: { stats: null } });

    expect(wrapper.find('.cs-stats').exists()).toBe(false);
  });
});
