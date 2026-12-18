/**
 * 可见性感知定时器：页面隐藏期间跳过 tick，重新可见时立即补一次。
 * 用于长驻轮询，避免后台标签页持续占用请求与渲染。
 */
export function startVisibleInterval(tick: () => void, intervalMs: number): () => void {
  const timer = window.setInterval(() => {
    if (document.hidden) return;
    tick();
  }, intervalMs);

  const onVisibilityChange = () => {
    if (!document.hidden) tick();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
