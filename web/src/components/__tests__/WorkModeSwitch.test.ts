import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import WorkModeSwitch from '../WorkModeSwitch.vue';

describe('侧栏模式切换', () => {
  it('展示两个模式并回传切换', async () => {
    const wrapper = mount(WorkModeSwitch, { props: { mode: 'daily' } });
    const buttons = wrapper.findAll('.cs-mode-option');
    expect(buttons).toHaveLength(2);
    expect(buttons[0].classes()).toContain('active');
    await buttons[1].trigger('click');
    expect(wrapper.emitted('switch')?.[0]).toEqual(['research']);
  });
});