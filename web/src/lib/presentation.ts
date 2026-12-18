export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

const roles: Record<string, string> = {
  explorer: '探索者', worker: '执行者', validator: '验证者', aggregator: '聚合中心',
};

const statuses: Record<string, { label: string; tone: StatusTone }> = {
  idle: { label: '待开始', tone: 'neutral' },
  created: { label: '已创建', tone: 'neutral' },
  assigned: { label: '已分配', tone: 'info' },
  running: { label: '运行中', tone: 'info' },
  awaiting_review: { label: '等待复核', tone: 'warning' },
  needs_revision: { label: '待修订', tone: 'warning' },
  approved: { label: '已通过', tone: 'success' },
  converged: { label: '已收敛', tone: 'success' },
  invalidated: { label: '已失效', tone: 'danger' },
  failed: { label: '失败', tone: 'danger' },
  partial: { label: '部分完成', tone: 'warning' },
  online: { label: '已连接', tone: 'success' },
  offline: { label: '连接中断', tone: 'danger' },
  connecting: { label: '连接中', tone: 'info' },
  mounted: { label: '已挂载', tone: 'success' },
  unmounted: { label: '待挂载', tone: 'neutral' },
  loading: { label: '加载中', tone: 'info' },
  dirty: { label: '待更新', tone: 'warning' },
};

export function roleLabel(role: string): string {
  return roles[role] ?? role;
}

export function statusLabel(status: string): string {
  return statuses[status]?.label ?? (status || '待确认');
}

export function statusTone(status: string): StatusTone {
  return statuses[status]?.tone ?? 'neutral';
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hour12: false,
});

export function formatTime(value: string): string {
  if (!value) return '—';
  const time = Date.parse(value);
  return Number.isFinite(time) ? dateFormatter.format(time) : value;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** 相对时间分桶：刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前 / N 年前。 */
export function formatRelativeTime(value: string | undefined, now = Date.now()): string {
  if (!value) return '';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return value;
  const diff = Math.max(0, now - at);
  if (diff < MINUTE_MS) return '刚刚';
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)} 分钟前`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)} 小时前`;
  if (diff < 30 * DAY_MS) return `${Math.floor(diff / DAY_MS)} 天前`;
  if (diff < 365 * DAY_MS) return `${Math.floor(diff / (30 * DAY_MS))} 个月前`;
  return `${Math.floor(diff / (365 * DAY_MS))} 年前`;
}
