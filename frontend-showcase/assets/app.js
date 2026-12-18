const ICONS = {
  overview: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18M9 21V9"/>',
  workflow: '<rect width="8" height="6" x="3" y="3" rx="1"/><rect width="8" height="6" x="13" y="15" rx="1"/><path d="M7 9v3a3 3 0 0 0 3 3h3M17 15v-3a3 3 0 0 0-3-3h-3"/>',
  agents: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  activity: '<path d="M3 12h4l3-9 4 18 3-9h4"/>',
  command: '<path d="m18 16 4-4-4-4M6 8l-4 4 4 4M14.5 4l-5 16"/>',
  bell: '<path d="M10.3 21a1.94 1.94 0 0 0 3.4 0M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  close: '<path d="m18 6-12 12M6 6l12 12"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  play: '<path d="m6 3 14 9-14 9z"/>',
  pause: '<rect width="4" height="16" x="6" y="4"/><rect width="4" height="16" x="14" y="4"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  filter: '<path d="M3 6h18M7 12h10M10 18h4"/>',
  cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
  layers: '<path d="m12.83 2.18 8 4a2 2 0 0 1 0 3.58l-8 4a2 2 0 0 1-1.66 0l-8-4a2 2 0 0 1 0-3.58l8-4a2 2 0 0 1 1.66 0Z"/><path d="m22 12.5-9.17 4.59a2 2 0 0 1-1.66 0L2 12.5M22 17.5l-9.17 4.59a2 2 0 0 1-1.66 0L2 17.5"/>',
  gauge: '<path d="m12 14 4-4M3.34 19a10 10 0 1 1 17.32 0"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 2.8 1.9 17a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 2.8a2 2 0 0 0-3.4 0Z"/>',
  spark: '<path d="m12 3-1.9 5.1L5 10l5.1 1.9L12 17l1.9-5.1L19 10l-5.1-1.9Z"/><path d="m5 3-.5 1.5L3 5l1.5.5L5 7l.5-1.5L7 5l-1.5-.5ZM19 17l-.5 1.5-1.5.5 1.5.5L19 21l.5-1.5L21 19l-1.5-.5Z"/>',
  terminal: '<path d="m4 17 6-6-6-6M12 19h8"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
  refresh: '<path d="M20 11a8.1 8.1 0 0 0-15.5-2M4 4v5h5M4 13a8.1 8.1 0 0 0 15.5 2M20 20v-5h-5"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  grid: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v1"/>',
  external: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  branch: '<circle cx="6" cy="3" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="6" cy="21" r="2"/><path d="M6 5v14M18 8a9 9 0 0 1-9 9H6"/>',
};

function icon(name, className = '') {
  return `<svg class="icon ${className}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ICONS.spark}</svg>`;
}

const page = document.body.dataset.page || 'overview';
const pageMeta = {
  overview: ['总览', '系统脉冲'],
  workspace: ['任务工作台', '卫星影像变化检测'],
  agents: ['Agent 目录', '协作成员'],
  activity: ['运行记录', '审计时间线'],
};

function renderShell() {
  const nav = [
    ['overview', 'index.html', 'overview', '总览'],
    ['workspace', 'workspace.html', 'workflow', '任务工作台'],
    ['agents', 'agents.html', 'agents', 'Agent 目录'],
    ['activity', 'activity.html', 'activity', '运行记录'],
  ];
  document.querySelector('[data-sidebar]').innerHTML = `
    <div class="brand-row">
      <a class="brand" href="index.html" aria-label="CordiSwarm 首页">
        <span class="brand-mark"><i></i><i></i><i></i></span>
        <span><strong>Cordi</strong><b>Swarm</b></span>
      </a>
      <button class="icon-button sidebar-close" type="button" aria-label="关闭导航" data-sidebar-close>${icon('close')}</button>
    </div>
    <p class="nav-kicker">Operations</p>
    <nav class="nav-list" aria-label="主导航">
      ${nav.map(([id, href, iconName, label]) => `<a class="nav-item" href="${href}" ${page === id ? 'aria-current="page"' : ''}>${icon(iconName)}<span>${label}</span><kbd>0${nav.findIndex((item) => item[0] === id) + 1}</kbd></a>`).join('')}
    </nav>
    <div class="sidebar-spacer"></div>
    <div class="system-card">
      <div class="system-card-title"><span class="pulse-dot"></span><span>Swarm Core</span><strong>ONLINE</strong></div>
      <div class="system-card-value"><strong>12</strong><span>agents ready</span></div>
      <div class="capacity"><span style="width: 68%"></span></div>
      <small>68% 可用并发容量</small>
    </div>
    <button class="profile" type="button" data-toast="个人菜单已打开">
      <span class="avatar avatar-mint">RS</span>
      <span class="profile-copy"><strong>Researcher</strong><small>Orchestrator</small></span>
      ${icon('more')}
    </button>`;

  const [label, context] = pageMeta[page];
  document.querySelector('[data-topbar]').innerHTML = `
    <div class="topbar-left">
      <button class="icon-button mobile-menu" type="button" aria-label="打开导航" data-sidebar-open>${icon('menu')}</button>
      <div class="breadcrumb"><a href="index.html">CordiSwarm</a><span>/</span><strong>${label}</strong><span class="context-name">/ ${context}</span></div>
    </div>
    <div class="topbar-actions">
      <button class="command-trigger" type="button" aria-label="打开快速搜索" aria-expanded="false" aria-controls="command-overlay" data-command-open>${icon('search')}<span>快速搜索</span><kbd>Ctrl K</kbd></button>
      <button class="icon-button" type="button" aria-label="通知" aria-expanded="false" aria-controls="notification-panel" title="通知" data-notifications>${icon('bell')}<i class="notice-dot"></i></button>
      <button class="profile-compact" type="button" aria-label="个人菜单" title="Researcher" data-toast="当前身份：Researcher"><span class="avatar avatar-mint">RS</span></button>
    </div>`;

  document.body.insertAdjacentHTML('beforeend', `
    <div class="mobile-scrim" data-sidebar-scrim></div>
    <div id="command-overlay" class="command-overlay" data-command-overlay hidden>
      <div class="command-dialog" role="dialog" aria-modal="true" aria-label="快速搜索">
        <div class="command-input">${icon('search')}<input type="search" aria-label="搜索页面或操作" placeholder="跳转页面或执行操作…" autocomplete="off" data-command-input><kbd>Esc</kbd></div>
        <div class="command-results" data-command-results>
          ${nav.map(([id, href, iconName, label], index) => `<a href="${href}" aria-keyshortcuts="Alt+${index + 1}" data-command-item>${icon(iconName)}<span><strong>${label}</strong><small>${pageMeta[id][1]}</small></span><kbd>Alt ${index + 1}</kbd></a>`).join('')}
          <button type="button" data-command-item data-command-key="Alt+N" aria-keyshortcuts="Alt+N" data-toast="新任务草稿已创建">${icon('plus')}<span><strong>创建新任务</strong><small>添加到任务工作台</small></span><kbd>Alt N</kbd></button>
        </div>
      </div>
    </div>
    <div id="notification-panel" class="notification-panel" role="dialog" aria-label="通知" data-notification-panel hidden>
      <div><strong>通知</strong><span>2 条未读</span></div>
      <button type="button"><i class="event-dot mint"></i><span><strong>验证门禁已通过</strong><small>卫星变化检测 · 刚刚</small></span></button>
      <button type="button"><i class="event-dot amber"></i><span><strong>Worker-03 等待资源</strong><small>GPU 队列 · 8 分钟前</small></span></button>
    </div>
    <div class="toast" role="status" aria-live="polite" data-toast-box></div>`);
}

function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((node) => {
    node.innerHTML = icon(node.dataset.icon);
  });
}

function setupShell() {
  const sidebar = document.querySelector('[data-sidebar]');
  const scrim = document.querySelector('[data-sidebar-scrim]');
  const openSidebar = () => {
    sidebar.classList.add('is-open');
    scrim.classList.add('is-visible');
    document.body.classList.add('menu-open');
  };
  const closeSidebar = () => {
    sidebar.classList.remove('is-open');
    scrim.classList.remove('is-visible');
    document.body.classList.remove('menu-open');
  };
  document.querySelector('[data-sidebar-open]')?.addEventListener('click', openSidebar);
  document.querySelector('[data-sidebar-close]')?.addEventListener('click', closeSidebar);
  scrim.addEventListener('click', closeSidebar);

  const overlay = document.querySelector('[data-command-overlay]');
  const input = document.querySelector('[data-command-input]');
  const commandTrigger = document.querySelector('[data-command-open]');
  let commandReturnFocus = null;
  let commandCloseTimer;
  const commandItems = () => [...document.querySelectorAll('[data-command-item]')].filter((item) => !item.hidden);
  const openCommand = () => {
    clearTimeout(commandCloseTimer);
    commandReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : commandTrigger;
    overlay.hidden = false;
    commandTrigger?.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => overlay.classList.add('is-visible'));
    setTimeout(() => { if (!overlay.hidden) input.focus(); }, 80);
  };
  const closeCommand = () => {
    clearTimeout(commandCloseTimer);
    overlay.classList.remove('is-visible');
    commandTrigger?.setAttribute('aria-expanded', 'false');
    commandCloseTimer = setTimeout(() => {
      overlay.hidden = true;
      input.value = '';
      filterCommands('');
      if (commandReturnFocus instanceof HTMLElement) commandReturnFocus.focus();
      commandReturnFocus = null;
    }, 160);
  };
  const filterCommands = (query) => {
    const term = query.trim().toLowerCase();
    document.querySelectorAll('[data-command-item]').forEach((item) => {
      item.hidden = term && !item.textContent.toLowerCase().includes(term);
    });
  };
  document.querySelector('[data-command-open]')?.addEventListener('click', openCommand);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) closeCommand(); });
  input.addEventListener('input', () => filterCommands(input.value));
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      overlay.hidden ? openCommand() : closeCommand();
    }
    if (event.key === 'Escape' && !overlay.hidden) closeCommand();
    if (!overlay.hidden && event.key === 'Tab') {
      const focusables = [input, ...commandItems()].filter((item) => item instanceof HTMLElement && !item.hasAttribute('disabled'));
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    if (!overlay.hidden && !event.metaKey && !event.ctrlKey && (event.altKey || event.target !== input)) {
      const shortcut = event.key.toLowerCase();
      const items = commandItems();
      if (event.altKey && /^[1-4]$/.test(shortcut) && items[Number(shortcut) - 1]) {
        event.preventDefault();
        items[Number(shortcut) - 1].click();
      } else if (event.altKey && shortcut === 'n' && items[items.length - 1]) {
        event.preventDefault();
        items[items.length - 1].click();
      }
    }
  });

  const notificationPanel = document.querySelector('[data-notification-panel]');
  const notificationTrigger = document.querySelector('[data-notifications]');
  document.querySelector('[data-notifications]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    notificationPanel.hidden = !notificationPanel.hidden;
    notificationTrigger?.setAttribute('aria-expanded', String(!notificationPanel.hidden));
  });
  document.addEventListener('click', (event) => {
    if (!notificationPanel.contains(event.target)) {
      notificationPanel.hidden = true;
      notificationTrigger?.setAttribute('aria-expanded', 'false');
    }
  });
}

let toastTimer;
function showToast(message) {
  const box = document.querySelector('[data-toast-box]');
  box.textContent = message;
  box.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('is-visible'), 2400);
}

function setupCommonInteractions() {
  document.querySelectorAll('[data-toast]').forEach((button) => button.addEventListener('click', () => showToast(button.dataset.toast)));
  document.querySelectorAll('[data-copy]').forEach((button) => button.addEventListener('click', async () => {
    const value = button.dataset.copy;
    try { await navigator.clipboard.writeText(value); } catch { /* clipboard can be unavailable on file:// */ }
    showToast(`已复制 ${value}`);
  }));

  const revealNodes = document.querySelectorAll('.reveal');
  if (typeof IntersectionObserver === 'function') {
    const revealObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => { if (entry.isIntersecting) entry.target.classList.add('is-visible'); });
    }, { threshold: 0.08 });
    revealNodes.forEach((node) => revealObserver.observe(node));
  } else {
    revealNodes.forEach((node) => node.classList.add('is-visible'));
  }

  document.querySelectorAll('.interactive-panel').forEach((panel) => {
    panel.addEventListener('pointermove', (event) => {
      const rect = panel.getBoundingClientRect();
      panel.style.setProperty('--pointer-x', `${event.clientX - rect.left}px`);
      panel.style.setProperty('--pointer-y', `${event.clientY - rect.top}px`);
    });
  });
}

function animateCounters() {
  document.querySelectorAll('[data-counter]').forEach((node) => {
    const target = Number(node.dataset.counter);
    const suffix = node.dataset.suffix || '';
    const decimals = Number(node.dataset.decimals || 0);
    const start = performance.now();
    const duration = 650;
    const tick = (now) => {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      node.textContent = `${(target * eased).toFixed(decimals)}${suffix}`;
      if (progress < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function setupNetworkCanvas() {
  const canvas = document.querySelector('[data-network]');
  if (!canvas) return;
  const context = canvas.getContext('2d');
  if (!context) return;
  const nodes = [
    { x: .5, y: .46, r: 23, color: '#75f0c9', label: 'CORE', phase: 0 },
    { x: .23, y: .25, r: 10, color: '#78b7ff', label: 'EX', phase: 1.4 },
    { x: .78, y: .22, r: 11, color: '#f5b86d', label: 'WK', phase: 2.1 },
    { x: .84, y: .68, r: 10, color: '#75f0c9', label: 'VL', phase: 3.6 },
    { x: .25, y: .73, r: 9, color: '#ff8293', label: 'RV', phase: 4.2 },
    { x: .56, y: .81, r: 8, color: '#a8b0aa', label: 'KB', phase: 5.1 },
  ];
  const edges = [[0,1],[0,2],[0,3],[0,4],[0,5],[1,2],[3,5],[4,5]];
  let width = 0;
  let height = 0;
  let hover = -1;
  const prefersReducedMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const resize = () => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    width = rect.width;
    height = rect.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(resize).observe(canvas);
  } else {
    window.addEventListener('resize', resize);
  }
  canvas.addEventListener('pointermove', (event) => {
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    hover = nodes.findIndex((node) => Math.hypot(node.x * width - x, node.y * height - y) < node.r + 9);
    canvas.style.cursor = hover >= 0 ? 'pointer' : 'default';
  });
  canvas.addEventListener('pointerleave', () => { hover = -1; });
  const selectNode = () => { if (hover >= 0) showToast(`${nodes[hover].label} 节点状态正常`); };
  canvas.addEventListener('click', selectNode);
  canvas.addEventListener('keydown', (event) => {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectNode();
      return;
    }
    event.preventDefault();
    const direction = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
    hover = (hover + direction + nodes.length) % nodes.length;
    canvas.setAttribute('aria-label', `${nodes[hover].label} 节点，按 Enter 查看状态`);
  });

  const draw = (time) => {
    context.clearRect(0, 0, width, height);
    edges.forEach(([a, b], edgeIndex) => {
      const from = nodes[a];
      const to = nodes[b];
      const x1 = from.x * width;
      const y1 = from.y * height;
      const x2 = to.x * width;
      const y2 = to.y * height;
      context.beginPath();
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      context.strokeStyle = 'rgba(150, 174, 165, .2)';
      context.lineWidth = 1;
      context.stroke();
      const progress = ((time / 1700) + edgeIndex * .14) % 1;
      context.beginPath();
      context.arc(x1 + (x2 - x1) * progress, y1 + (y2 - y1) * progress, 2.2, 0, Math.PI * 2);
      context.fillStyle = from.color;
      context.shadowBlur = 12;
      context.shadowColor = from.color;
      context.fill();
      context.shadowBlur = 0;
    });
    nodes.forEach((node, index) => {
      const x = node.x * width;
      const y = node.y * height;
      const pulse = 1 + Math.sin(time / 850 + node.phase) * .05;
      context.beginPath();
      context.arc(x, y, (node.r + 7) * pulse, 0, Math.PI * 2);
      context.fillStyle = `${node.color}12`;
      context.fill();
      context.beginPath();
      context.arc(x, y, node.r * (index === hover ? 1.12 : 1), 0, Math.PI * 2);
      context.fillStyle = '#111719';
      context.strokeStyle = node.color;
      context.lineWidth = index === hover ? 2 : 1;
      context.shadowBlur = index === 0 || index === hover ? 22 : 9;
      context.shadowColor = `${node.color}66`;
      context.fill();
      context.stroke();
      context.shadowBlur = 0;
      context.fillStyle = node.color;
      context.font = `700 ${index === 0 ? 9 : 7}px "JetBrains Mono", monospace`;
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText(node.label, x, y);
    });
    if (!prefersReducedMotion) requestAnimationFrame(draw);
  };
  resize();
  requestAnimationFrame(draw);
}

function setupWorkspace() {
  const nodes = document.querySelectorAll('[data-task-node]');
  const title = document.querySelector('[data-inspector-title]');
  const role = document.querySelector('[data-inspector-role]');
  const status = document.querySelector('[data-inspector-status]');
  const copy = document.querySelector('[data-inspector-copy]');
  const output = document.querySelector('[data-inspector-output]');
  nodes.forEach((node) => node.addEventListener('click', () => {
    nodes.forEach((item) => item.classList.remove('is-selected'));
    node.classList.add('is-selected');
    title.textContent = node.dataset.title;
    role.textContent = node.dataset.role;
    status.textContent = node.dataset.status;
    status.className = `status-pill ${node.dataset.tone}`;
    copy.textContent = node.dataset.copy;
    output.textContent = node.dataset.output;
  }));

  const runButton = document.querySelector('[data-run-toggle]');
  runButton?.addEventListener('click', () => {
    const paused = runButton.dataset.state === 'paused';
    runButton.dataset.state = paused ? 'running' : 'paused';
    runButton.innerHTML = `${icon(paused ? 'pause' : 'play')}<span>${paused ? '暂停运行' : '继续运行'}</span>`;
    document.querySelector('[data-workspace-state]').textContent = paused ? '正在运行' : '已暂停';
    showToast(paused ? '任务已继续运行' : '任务已暂停，检查点已保存');
  });

  document.querySelectorAll('[data-speed]').forEach((button) => button.addEventListener('click', () => {
    document.querySelectorAll('[data-speed]').forEach((item) => item.classList.remove('is-active'));
    button.classList.add('is-active');
    showToast(`执行速度已切换为 ${button.textContent}`);
  }));
}

function setupAgents() {
  const search = document.querySelector('[data-agent-search]');
  const cards = [...document.querySelectorAll('[data-agent-card]')];
  const filters = document.querySelectorAll('[data-agent-filter]');
  let activeFilter = 'all';
  const apply = () => {
    const term = search.value.trim().toLowerCase();
    cards.forEach((card) => {
      const matchesText = card.textContent.toLowerCase().includes(term);
      const matchesFilter = activeFilter === 'all' || card.dataset.state === activeFilter;
      card.hidden = !(matchesText && matchesFilter);
    });
    const visible = cards.filter((card) => !card.hidden).length;
    document.querySelector('[data-agent-count]').textContent = `${visible} 个 Agent`;
  };
  search?.addEventListener('input', apply);
  filters.forEach((button) => button.addEventListener('click', () => {
    filters.forEach((item) => item.classList.remove('is-active'));
    button.classList.add('is-active');
    activeFilter = button.dataset.agentFilter;
    apply();
  }));
  document.querySelectorAll('[data-availability]').forEach((toggle) => toggle.addEventListener('click', () => {
    const next = toggle.getAttribute('aria-pressed') !== 'true';
    // 现有 aria-label 形如「Validator-02 调度状态」，剥离中文后缀得到 Agent 名，避免逐卡加 data 属性。
    const agentName = (toggle.getAttribute('aria-label') || '').replace(/\s*调度状态.*$/, '') || 'Agent';
    toggle.setAttribute('aria-pressed', String(next));
    toggle.setAttribute('aria-label', `${agentName} 调度状态：${next ? '在线' : '离线'}`);
    showToast(next ? 'Agent 已加入调度池' : 'Agent 已设为离线');
  }));
}

function setupActivity() {
  const filters = document.querySelectorAll('[data-log-filter]');
  const rows = [...document.querySelectorAll('[data-log-row]')];
  const count = document.querySelector('[data-log-count]');
  filters.forEach((button) => button.addEventListener('click', () => {
    filters.forEach((item) => item.classList.remove('is-active'));
    button.classList.add('is-active');
    const filter = button.dataset.logFilter;
    rows.forEach((row) => { row.hidden = filter !== 'all' && row.dataset.kind !== filter; });
    if (count) count.textContent = `${rows.filter((row) => !row.hidden).length} 条记录`;
  }));
  document.querySelectorAll('[data-log-toggle]').forEach((button) => button.addEventListener('click', () => {
    const row = button.closest('[data-log-row]');
    const expanded = row.classList.toggle('is-expanded');
    button.setAttribute('aria-expanded', String(expanded));
  }));
}

renderShell();
hydrateIcons();
setupShell();
setupCommonInteractions();
animateCounters();
setupNetworkCanvas();
setupWorkspace();
setupAgents();
setupActivity();
