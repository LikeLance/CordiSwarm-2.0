import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import WorkModeCards from '../WorkModeCards.vue';

describe('工作模式双卡片', () => {
  it('渲染日常与科研两张卡片并回传选择', async () => {
    const wrapper = mount(WorkModeCards, { props: { mode: 'daily' } });
    const cards = wrapper.findAll('.cs-work-card');
    expect(cards).toHaveLength(2);
    expect(cards[0].text()).toContain('日常 Work');
    expect(cards[1].text()).toContain('科研 Work');
    expect(cards[0].classes()).toContain('selected');

    await cards[1].trigger('click');
    expect(wrapper.emitted('select')?.[0]).toEqual(['research']);
  });
});