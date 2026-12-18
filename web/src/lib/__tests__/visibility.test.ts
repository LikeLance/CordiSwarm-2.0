/** 可见性感知定时器契约 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startVisibleInterval } from '../visibility';

function setHidden(value: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
}

afterEach(() => {
  vi.useRealTimers();
  setHidden(false);
});

describe('startVisibleInterval', () => {
  it('页面可见时按间隔触发', () => {
    vi.useFakeTimers();
    setHidden(false);
    const tick = vi.fn();

    const stop = startVisibleInterval(tick, 1000);
    vi.advanceTimersByTime(3000);
    stop();

    expect(tick).toHaveBeenCalledTimes(3);
  });

  it('页面隐藏时跳过触发', () => {
    vi.useFakeTimers();
    setHidden(true);
    const tick = vi.fn();

    const stop = startVisibleInterval(tick, 1000);
    vi.advanceTimersByTime(3000);
    stop();

    expect(tick).not.toHaveBeenCalled();
  });

  it('重新可见时立即补一次', () => {
    vi.useFakeTimers();
    setHidden(true);
    const tick = vi.fn();

    const stop = startVisibleInterval(tick, 1000);
    setHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));

    expect(tick).toHaveBeenCalledTimes(1);
    stop();
  });

  it('停止后不再触发', () => {
    vi.useFakeTimers();
    setHidden(false);
    const tick = vi.fn();

    startVisibleInterval(tick, 1000)();
    vi.advanceTimersByTime(3000);
    setHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));

    expect(tick).not.toHaveBeenCalled();
  });
});
