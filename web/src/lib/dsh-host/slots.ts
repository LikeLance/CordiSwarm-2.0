/**
 * DSH slot 注册表宿主侧实现：与 DSH packages/client/ui-slots/src/index.ts 的 SlotCore 同语义。
 *
 * 覆盖声明表（children）、kind 校验、priority 遮蔽、声明生命周期（inject）与释放级联，
 * 以及渲染侧读取面 entriesOfSlot / version / subscribe。
 */

/** slot 基数：单占位、有序列表、按键分派、选择器链。 */
export type SlotKind = 'single' | 'list' | 'keyed' | 'chain';

/** slot 数据上下文。 */
export type SlotScope = 'root' | 'session-maybe' | 'session';

/** 列表条目标签：字符串，或按当前语言重算的取值函数。 */
export type SlotLabel = string | (() => string);

/** 声明表里的一项：kind/scope 与父级注入面。 */
export interface SlotSpec {
  kind: SlotKind;
  scope: SlotScope;
  inject?: object;
}

/** 一条在册登记（类型在渲染边界擦除）。 */
export interface StoredEntry {
  component: unknown;
  options: { key?: string; id?: string; order?: number; label?: SlotLabel; priority?: number };
  select?: ((owner: never) => unknown) | undefined;
  inject?: ((...args: never[]) => Record<string, unknown>) | undefined;
  children?: Record<string, SlotSpec> | undefined;
  store?: unknown;
  locale?: string | undefined;
  registrant?: string | undefined;
}

/** register() 的入参（类型擦除视图）。 */
export interface SlotRegisterOptions {
  name: string;
  children?: Record<string, SlotSpec>;
  store?: unknown;
  locale?: string;
  registrant?: string;
  inject?: (...args: never[]) => Record<string, unknown>;
  key?: string;
  id?: string;
  order?: number;
  label?: SlotLabel;
  priority?: number;
  select?: (owner: never) => unknown;
}

/** JSON 安全的在册占用项。 */
export interface LiveSlotOccupant {
  registrant?: string;
  key?: string;
  id?: string;
  order?: number;
  priority: number;
  active: boolean;
}

/** JSON 安全的实时声明树。 */
export interface LiveSlotNode {
  name: string;
  kind: SlotKind;
  scope: SlotScope;
  declaredBy?: string;
  occupants: LiveSlotOccupant[];
  children: LiveSlotNode[];
}

/** 读取时解析列表标签。 */
export function resolveSlotLabel(label: SlotLabel | undefined): string | undefined {
  return typeof label === 'function' ? label() : label;
}

/** 标准源名 → 渲染侧 Hook prop 名（sessions → useSessions）。 */
export function standardHookPropName(name: string): string {
  return `use${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`;
}

interface SlotRecord {
  spec: SlotSpec | undefined;
  declaredBy: string | undefined;
  parent: string | undefined;
  declarationEpoch: number;
  entries: readonly StoredEntry[];
  version: number;
  listeners: Set<() => void>;
  declarationListeners: Set<() => void>;
}

const NO_ENTRIES: readonly StoredEntry[] = Object.freeze([]);

/** 纯登记表内核（无框架依赖），语义对齐 DSH SlotCore。 */
export class DshSlotCore {
  private readonly records = new Map<string, SlotRecord>();
  private readonly mutateListeners = new Set<(key: string) => void>();
  /** 渲染崩溃后从所在格投影中退出的登记（生命周期内一次性）。 */
  private readonly abdicated = new WeakSet<StoredEntry>();
  private readonly dirty = new Set<SlotRecord>();
  private flushScheduled = false;

  constructor() {
    const root = this.record('root');
    root.spec = { kind: 'single', scope: 'root' };
    root.declaredBy = '(built-in)';
    root.declarationEpoch = 1;
  }

  /**
   * 向已声明的 slot 贡献一个组件，并可同时声明子 slot。
   * @param options - 登记选项：目标 name、children 声明表、kind 形状字段。
   * @param component - 组件（渲染边界擦除）。
   * @returns 注销函数：移除该贡献并级联塌陷其声明的子 slot。
   */
  register(options: SlotRegisterOptions, component: unknown): () => void {
    const rec = this.records.get(options.name);
    if (!rec?.spec) {
      throw new Error(`slot "${options.name}" is not declared (a parent entry's children table must declare it)`);
    }
    const spec = rec.spec;
    const priority = options.priority ?? 0;
    const occupantHint = (occupant: StoredEntry): string =>
      `at priority ${priority}${occupant.registrant !== undefined ? ` (registered by ${occupant.registrant})` : ''} — register at a different priority to shadow it (lowest renders)`;
    switch (spec.kind) {
      case 'single': {
        const occupant = rec.entries.find(entry => (entry.options.priority ?? 0) === priority);
        if (occupant) throw new Error(`single slot "${options.name}" already has a registration ${occupantHint(occupant)}`);
        break;
      }
      case 'keyed': {
        if (options.key === undefined) throw new Error(`keyed slot "${options.name}" requires options.key`);
        const occupant = rec.entries.find(entry => entry.options.key === options.key && (entry.options.priority ?? 0) === priority);
        if (occupant) throw new Error(`keyed slot "${options.name}" already has an entry for key "${options.key}" ${occupantHint(occupant)}`);
        break;
      }
      case 'list': {
        if (options.id === undefined) throw new Error(`list slot "${options.name}" requires options.id`);
        const occupant = rec.entries.find(entry => entry.options.id === options.id && (entry.options.priority ?? 0) === priority);
        if (occupant) throw new Error(`list slot "${options.name}" already has an entry with id "${options.id}" ${occupantHint(occupant)}`);
        break;
      }
      case 'chain': {
        if (options.select === undefined) throw new Error(`chain slot "${options.name}" requires options.select`);
        break;
      }
    }
    if (options.children) {
      for (const childKey of Object.keys(options.children)) {
        const childRec = this.records.get(childKey);
        if (childRec?.spec) {
          throw new Error(`slot "${childKey}" is already declared (by ${childRec.declaredBy ?? 'an unknown entry'})`);
        }
      }
    }

    const entry: StoredEntry = {
      component,
      options: {
        ...(options.key !== undefined ? { key: options.key } : {}),
        ...(options.id !== undefined ? { id: options.id } : {}),
        ...(options.order !== undefined ? { order: options.order } : {}),
        ...(options.label !== undefined ? { label: options.label } : {}),
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
      },
      ...(options.select !== undefined ? { select: options.select } : {}),
      ...(options.inject !== undefined ? { inject: options.inject } : {}),
      ...(options.children !== undefined ? { children: options.children } : {}),
      ...(options.store !== undefined ? { store: options.store } : {}),
      ...(options.locale !== undefined ? { locale: options.locale } : {}),
      ...(options.registrant !== undefined ? { registrant: options.registrant } : {}),
    };
    const next = [...rec.entries, entry];
    next.sort(spec.kind === 'list'
      ? (a, b) => ((a.options.priority ?? 0) - (b.options.priority ?? 0)) || ((a.options.order ?? 0) - (b.options.order ?? 0))
      : (a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0));
    rec.entries = next;
    this.markDirty(options.name, rec);
    if (options.children) {
      const declarations: [string, SlotRecord][] = [];
      for (const [childKey, childSpec] of Object.entries(options.children)) {
        const childRec = this.record(childKey);
        childRec.spec = childSpec;
        childRec.declaredBy = `an entry in "${options.name}"${options.registrant ? ` (${options.registrant})` : ''}`;
        childRec.parent = options.name;
        childRec.declarationEpoch += 1;
        declarations.push([childKey, childRec]);
      }
      for (const [childKey, childRec] of declarations) this.markDirty(childKey, childRec);
      for (const [, childRec] of declarations) this.notifyDeclaration(childRec);
    }
    return () => {
      if (!rec.entries.includes(entry)) return;
      rec.entries = rec.entries.filter(candidate => candidate !== entry);
      this.markDirty(options.name, rec);
      this.releaseEntry(entry);
    };
  }

  /** 该登记是否仍在册（渲染侧陈旧授权探针）。 */
  isLive(entry: StoredEntry): boolean {
    for (const rec of this.records.values()) if (rec.entries.includes(entry)) return true;
    return false;
  }

  /** 某个 key 的原始在册条目（注册序；list 按 order 细化）。 */
  entries(key: string): readonly StoredEntry[] {
    return this.records.get(key)?.entries ?? NO_ENTRIES;
  }

  /** 某个 key 的遮蔽胜出者：每个占位格优先级最低的在册条目。 */
  entriesOfSlot(key: string): readonly StoredEntry[] {
    const rec = this.records.get(key);
    if (!rec?.spec) return NO_ENTRIES;
    const kind = rec.spec.kind;
    if (kind === 'chain') return rec.entries;
    const heads: StoredEntry[] = [];
    const seen = new Set<string | undefined>();
    for (const entry of rec.entries) {
      if (this.abdicated.has(entry)) continue;
      const cell = kind === 'keyed' ? entry.options.key : kind === 'list' ? entry.options.id : undefined;
      if (seen.has(cell)) continue;
      seen.add(cell);
      heads.push(entry);
    }
    return heads;
  }

  /**
   * 渲染崩溃上报：把该登记从所在格的投影中退出（一次性），版本随普通变更通道推进，
   * 出口就会重新落到该格的下一个存活者。登记本身保留在台账上，注销权仍属注册者。
   * @param entry - 崩溃的登记。
   * @returns 本次是否真的退位（重复上报返回 false）。
   */
  abdicate(entry: StoredEntry): boolean {
    if (this.abdicated.has(entry)) return false;
    for (const [key, rec] of this.records) {
      if (!rec.entries.includes(entry)) continue;
      this.abdicated.add(entry);
      this.markDirty(key, rec);
      return true;
    }
    return false;
  }

  /** 动态 key 的声明查询。 */
  specDynamic(key: string): SlotSpec | undefined {
    return this.records.get(key)?.spec;
  }

  /** 声明寿命：创建与塌陷各推进一次，普通登记增删不改变。 */
  declarationEpoch(key: string): number {
    return this.records.get(key)?.declarationEpoch ?? 0;
  }

  /** 登记变更订阅（按微任务批量通知）。 */
  subscribe(key: string, fn: () => void): () => void {
    const rec = this.record(key);
    rec.listeners.add(fn);
    return () => { rec.listeners.delete(fn); };
  }

  /** 声明寿命边界订阅（同步通知）。 */
  subscribeDeclaration(key: string, fn: () => void): () => void {
    const rec = this.record(key);
    rec.declarationListeners.add(fn);
    return () => { rec.declarationListeners.delete(fn); };
  }

  /** 单调版本号（每次变更同步自增，供 uSES 配对）。 */
  getVersion(key: string): number {
    return this.records.get(key)?.version ?? 0;
  }

  /** 每次变更同步回调（未批量）。 */
  onMutate(fn: (key: string) => void): () => void {
    this.mutateListeners.add(fn);
    return () => { this.mutateListeners.delete(fn); };
  }

  /** 导出当前声明拓扑（无组件、无可执行钩子）。 */
  snapshot(root?: string): LiveSlotNode[] {
    const build = (name: string, seen: Set<string>): LiveSlotNode | undefined => {
      const record = this.records.get(name);
      if (record?.spec === undefined || seen.has(name)) return undefined;
      const branch = new Set(seen);
      branch.add(name);
      const active = new Set(this.entriesOfSlot(name));
      const children = [...this.records.entries()]
        .filter(([, candidate]) => candidate.spec !== undefined && candidate.parent === name)
        .flatMap(([child]) => {
          const node = build(child, branch);
          return node === undefined ? [] : [node];
        });
      return {
        name,
        kind: record.spec.kind,
        scope: record.spec.scope,
        ...record.declaredBy === undefined ? {} : { declaredBy: record.declaredBy },
        occupants: record.entries.map(entry => ({
          ...entry.registrant === undefined ? {} : { registrant: entry.registrant },
          ...entry.options.key === undefined ? {} : { key: entry.options.key },
          ...entry.options.id === undefined ? {} : { id: entry.options.id },
          ...entry.options.order === undefined ? {} : { order: entry.options.order },
          priority: entry.options.priority ?? 0,
          active: active.has(entry),
        })),
        children,
      };
    };
    if (root !== undefined) {
      const node = build(root, new Set());
      return node === undefined ? [] : [node];
    }
    return [...this.records.entries()]
      .filter(([, record]) => record.spec !== undefined
        && (record.parent === undefined || this.records.get(record.parent)?.spec === undefined))
      .flatMap(([name]) => {
        const node = build(name, new Set());
        return node === undefined ? [] : [node];
      });
  }

  /** 释放一条被移除的登记：递归塌陷它声明的子 slot。 */
  private releaseEntry(entry: StoredEntry): void {
    if (!entry.children) return;
    for (const childKey of Object.keys(entry.children)) {
      const childRec = this.records.get(childKey);
      if (!childRec) continue;
      const doomed = childRec.entries;
      childRec.spec = undefined;
      childRec.declaredBy = undefined;
      childRec.parent = undefined;
      childRec.declarationEpoch += 1;
      childRec.entries = NO_ENTRIES;
      this.markDirty(childKey, childRec);
      this.notifyDeclaration(childRec);
      for (const dead of doomed) this.releaseEntry(dead);
    }
  }

  private record(key: string): SlotRecord {
    let rec = this.records.get(key);
    if (!rec) {
      rec = {
        spec: undefined,
        declaredBy: undefined,
        parent: undefined,
        declarationEpoch: 0,
        entries: NO_ENTRIES,
        version: 0,
        listeners: new Set(),
        declarationListeners: new Set(),
      };
      this.records.set(key, rec);
    }
    return rec;
  }

  private markDirty(key: string, rec: SlotRecord): void {
    rec.version += 1;
    for (const fn of [...this.mutateListeners]) fn(key);
    this.dirty.add(rec);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => { this.flush(); });
    }
  }

  private notifyDeclaration(rec: SlotRecord): void {
    for (const fn of [...rec.declarationListeners]) fn();
  }

  private flush(): void {
    this.flushScheduled = false;
    const dirty = [...this.dirty];
    this.dirty.clear();
    for (const rec of dirty) for (const fn of [...rec.listeners]) fn();
  }
}
