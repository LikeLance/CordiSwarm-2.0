/**
 * DSH 产物里的 ESM 文本 → CommonJS 文本，供宿主用 new Function 直接执行。
 *
 * 在语句位置（文件开头、分号/花括号之后）识别 import/export 声明，因此同时覆盖排版过的
 * 产物与压成一行的产物；字符串字面量动态 import 转成模块表的 __lazyImport（首次取用时
 * 按需续取）。遇到不支持的形式抛真实错误，不静默降级。
 */

const STATEMENT_START = /(^|[;{}\n])([ \t]*)(import(?=[\s{*'"])|export(?=[\s{*]))/g;
const IMPORT_SIDE_EFFECT = /^import\s*(["'])([^"']+)\1\s*;?/;
const IMPORT_FROM = /^import\s*([\s\S]*?)\s*from\s*(["'])([^"']+)\2\s*;?/;
const EXPORT_LIST = /^export\s*\{([^}]*)\}\s*(?:from\s*(["'])([^"']+)\2\s*)?;?/;
const EXPORT_STAR = /^export\s*\*\s*from\s*(["'])([^"']+)\1\s*;?/;
const EXPORT_DEFAULT = /^export\s+default\s+/;
const EXPORT_DECLARATION = /^export\s+(?:async\s+)?(const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/;
const DYNAMIC_IMPORT = /import\(\s*(['"])([^'"]+)\1\s*\)/g;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** 一条被改写的声明。 */
interface DshEsmEdit {
  /** 起始下标（import/export 关键字处）。 */
  start: number;
  /** 结束下标（不含）。 */
  end: number;
  /** 改写后的 CommonJS 文本。 */
  text: string;
  /** 声明的来源说明符（静态 import / re-export 才有）。 */
  specifier?: string;
  /**
   * export class/function 的绑定名：类体/函数体结束后再写 exports 赋值。
   * class 有 TDZ，赋值必须落在完整定义之后。
   */
  trailingExport?: string;
}

/** 跳过一段字符串或模板字面量。 */
function skipString(source: string, start: number): number {
  const quote = source[start]!;
  let index = start + 1;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '\\') { index += 2; continue; }
    if (quote === `` && char === '$' && source[index + 1] === '{') {
      index += 2;
      let depth = 1;
      while (index < source.length && depth > 0) {
        const inner = source[index]!;
        if (inner === '"' || inner === "'" || inner === ``) { index = skipString(source, index); continue; }
        if (inner === '{') depth += 1;
        else if (inner === '}') depth -= 1;
        index += 1;
      }
      continue;
    }
    if (char === quote) return index + 1;
    index += 1;
  }
  return source.length;
}

/**
 * 跳过空白与注释，返回下一处真实 token 的起始下标。
 * @param source - 产物文本。
 * @param from - 起始下标。
 * @returns 真实 token 下标（到文件末尾则为 source.length）。
 */
function skipTrivia(source: string, from: number): number {
  let index = from;
  while (index < source.length) {
    const char = source[index]!;
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') { index += 1; continue; }
    if (char === '/' && source[index + 1] === '/') {
      const lineEnd = source.indexOf('\n', index);
      index = lineEnd < 0 ? source.length : lineEnd + 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const blockEnd = source.indexOf('*/', index);
      index = blockEnd < 0 ? source.length : blockEnd + 2;
      continue;
    }
    break;
  }
  return index;
}

/**
 * 跳过一个正则字面量（含字符类与转义），返回结束下标。
 * 不是正则时原样返回 start（调用方已排除 // 与 /* 注释）。
 * @param source - 产物文本。
 * @param start - 起始下标（指向 /）。
 * @returns 结束下标。
 */
function skipRegexLiteral(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '\\') { index += 2; continue; }
    if (char === '\n') return start + 1;
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) {
      index += 1;
      while (index < source.length && /[a-z]/.test(source[index]!)) index += 1;
      return index;
    }
    index += 1;
  }
  return start + 1;
}

/** 正则起始上下文：/ 紧跟这些字符时按字面量跳过，而不是除号。 */
const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

/** 无分号产物在语句关键字前按 ASI 收束。 */
const ASI_STATEMENT_START = /^(?:export\b|import\b|function\b|class\b|const\b|let\b|var\b)/;

/**
 * 找到一条声明/表达式的结束位置。
 * @param source - 产物文本。
 * @param from - 起始下标。
 * @param stop - semicolon：深度 0 的分号，或括号收束后的 ASI；brace：配平的右花括号。
 * @returns 结束下标（不含）。
 */
function findStatementEnd(source: string, from: number, stop: 'semicolon' | 'brace'): number {
  let depth = 0;
  let index = from;
  let lastSignificant = '';
  while (index < source.length) {
    const char = source[index]!;
    if (char === '"' || char === "'" || char === ``) { index = skipString(source, index); lastSignificant = '"'; continue; }
    if (char === '/' && source[index + 1] === '/') {
      const lineEnd = source.indexOf('\n', index);
      index = lineEnd < 0 ? source.length : lineEnd + 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const blockEnd = source.indexOf('*/', index);
      index = blockEnd < 0 ? source.length : blockEnd + 2;
      continue;
    }
    if (char === '/' && REGEX_PRECEDERS.has(lastSignificant)) {
      index = skipRegexLiteral(source, index);
      lastSignificant = '/';
      continue;
    }
    if (char === '(' || char === '[' || char === '{') { depth += 1; index += 1; lastSignificant = char; continue; }
    if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      index += 1;
      lastSignificant = char;
      if (depth <= 0 && stop === 'brace') return index;
      if (depth === 0 && stop === 'semicolon') {
        // 无分号产物：先跳过空白/注释，再判断是否续接（. / 二元运算符）。注释不是除号。
        const next = skipTrivia(source, index);
        const rest = source.slice(next);
        const cont = /^(?:[.([]|[+\-*/%|&^?:]|&&|\|\||\?\?|\*\*)/.exec(rest);
        if (cont === null) {
          if (source[next] === ';') return next + 1;
          return index;
        }
      }
      continue;
    }
    if (char === ';' && depth === 0 && stop === 'semicolon') return index + 1;
    if ((char === ' ' || char === '\t' || char === '\n' || char === '\r') && depth === 0 && stop === 'semicolon') {
      // 无括号也无分号的语句（export const x = true）在下一个语句关键字前 ASI 收束。
      const next = skipTrivia(source, index);
      if (next >= source.length || ASI_STATEMENT_START.test(source.slice(next))) return index;
    }
    if (char !== ' ' && char !== '\t' && char !== '\n' && char !== '\r') lastSignificant = char;
    index += 1;
  }
  return source.length;
}

/** 说明符 → require 调用文本。 */
function requireCall(specifier: string): string {
  return `__require(${JSON.stringify(specifier)})`;
}

/** 字符串字面量动态 import → 模块表按需取回。 */
function rewriteDynamicImports(text: string): string {
  return text.replace(DYNAMIC_IMPORT, (_match, quote: string, specifier: string) => `__lazyImport(${quote}${specifier}${quote})`);
}

/** 具名绑定子句 → 解构模式（a as b → a: b）。 */
function namedBindings(clause: string): string {
  const inner = clause.trim().replace(/^\{\s*/, '').replace(/\s*\}$/, '');
  const bindings = inner.split(',').map(part => part.trim()).filter(part => part !== '').map(part => {
    const alias = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
    if (alias !== null) return `${alias[1]!}: ${alias[2]!}`;
    if (!IDENTIFIER.test(part)) throw new Error(`不支持的导入绑定：${part}`);
    return part;
  });
  return `{ ${bindings.join(', ')} }`;
}

/** 导入子句 → CommonJS 语句。 */
function importStatements(clause: string, specifier: string): string {
  const rest = clause.trim();
  const call = requireCall(specifier);
  if (rest.startsWith('{')) return `const ${namedBindings(rest)} = ${call};`;
  if (rest.startsWith('*')) {
    const namespace = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(rest);
    if (namespace === null) throw new Error(`不支持的命名空间导入：${rest}`);
    return `const ${namespace[1]!} = ${call};`;
  }
  const comma = rest.indexOf(',');
  if (comma < 0) {
    if (!IDENTIFIER.test(rest)) throw new Error(`不支持的默认导入：${rest}`);
    return `const ${rest} = __interopDefault(${call});`;
  }
  return [
    importStatements(rest.slice(0, comma).trim(), specifier),
    importStatements(rest.slice(comma + 1).trim(), specifier),
  ].join('\n');
}

/** 导出清单 → CommonJS 赋值语句。 */
function exportListStatements(body: string, specifier: string | undefined, index: number): string {
  const statements: string[] = [];
  const reexport = `__reexport${String(index)}`;
  if (specifier !== undefined) statements.push(`const ${reexport} = ${requireCall(specifier)};`);
  for (const raw of body.split(',')) {
    const entry = raw.trim();
    if (entry === '') continue;
    const alias = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(entry);
    const local = alias === null ? entry : alias[1]!;
    const exported = alias === null ? entry : alias[2]!;
    if (!IDENTIFIER.test(local) || !IDENTIFIER.test(exported)) throw new Error(`不支持的导出绑定：${entry}`);
    const value = specifier === undefined ? local : `${reexport}.${local}`;
    statements.push(exported === 'default' ? `exports.default = ${value};` : `exports.${exported} = ${value};`);
  }
  return statements.join('\n');
}

/** 顶层多声明符（`const a = 1, b = 2`）检测；数组/对象字面量内的逗号不计。 */
function hasTopLevelComma(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0 && /^\s*[A-Za-z_$][\w$]*\s*=/.test(text.slice(i + 1))) return true;
  }
  return false;
}

/**
 * 解析一条语句位置的 import/export 声明。
 * @param source - 产物文本。
 * @param start - 关键字下标。
 * @param index - 该文件内第几条声明（re-export 临时名用）。
 * @returns 改写结果。
 */
function parseStatement(source: string, start: number, index: number): DshEsmEdit {
  const rest = source.slice(start);
  if (rest.startsWith('import')) {
    const sideEffect = IMPORT_SIDE_EFFECT.exec(rest);
    if (sideEffect !== null) {
      return { start, end: start + sideEffect[0].length, text: `${requireCall(sideEffect[2]!)};`, specifier: sideEffect[2]! };
    }
    const imported = IMPORT_FROM.exec(rest);
    if (imported !== null) {
      return {
        start,
        end: start + imported[0].length,
        text: importStatements(imported[1]!, imported[3]!),
        specifier: imported[3]!,
      };
    }
    throw new Error(`不支持的导入：${rest.slice(0, 80)}`);
  }
  const exportedList = EXPORT_LIST.exec(rest);
  if (exportedList !== null) {
    const specifier = exportedList[3];
    const edit: DshEsmEdit = {
      start,
      end: start + exportedList[0].length,
      text: exportListStatements(exportedList[1]!, specifier, index),
    };
    if (specifier !== undefined) edit.specifier = specifier;
    return edit;
  }
  const exportedStar = EXPORT_STAR.exec(rest);
  if (exportedStar !== null) {
    return {
      start,
      end: start + exportedStar[0].length,
      text: `Object.assign(exports, ${requireCall(exportedStar[2]!)});`,
      specifier: exportedStar[2]!,
    };
  }
  const exportedDefault = EXPORT_DEFAULT.exec(rest);
  if (exportedDefault !== null) {
    const valueStart = start + exportedDefault[0].length;
    const named = /^(?:async\s+)?(?:function|class)\s+[A-Za-z_$][\w$]*/.exec(source.slice(valueStart));
    if (named !== null) {
      const name = /^(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/.exec(named[0])![1]!;
      const bodyStart = source.indexOf('{', valueStart + named[0].length);
      const end = bodyStart < 0 ? source.length : findStatementEnd(source, bodyStart, 'brace');
      return { start, end, text: `${source.slice(valueStart, end)}\nexports.default = ${name};` };
    }
    if (/^(?:async\s+)?(?:function|class)\b/.test(source.slice(valueStart))) throw new Error('不支持的匿名默认导出');
    const end = findStatementEnd(source, valueStart, 'semicolon');
    const value = source.slice(valueStart, end).replace(/;\s*$/, '');
    return { start, end, text: `exports.default = ${value};` };
  }
  const declaration = EXPORT_DECLARATION.exec(rest);
  if (declaration !== null) {
    const kind = declaration[1]!;
    const name = declaration[2]!;
    const header = declaration[0].replace(/^export\s+/, '');
    if (kind === 'function' || kind === 'class') {
      // 只去掉 export 关键字；exports 赋值延后到类体/函数体结束（TDZ / 原型补充语句）。
      return { start, end: start + declaration[0].length, text: header, trailingExport: name };
    }
    const end = findStatementEnd(source, start + declaration[0].length, 'semicolon');
    const body = source.slice(start, end).replace(/^export\s+/, '');
    // header 长度 = 「const name」；逗号只看初始化器，避免数组/对象字面量被误判
    if (hasTopLevelComma(body.slice(header.length))) throw new Error(`不支持的复合声明导出：${body.slice(0, 80)}`);
    return { start, end, text: `${body}\nexports.${name} = ${name};` };
  }
  throw new Error(`不支持的 ESM 语法：${rest.slice(0, 80)}`);
}

/**
 * 扫描全部语句位置的 import/export 声明。
 * @param source - 产物文本。
 * @returns 按出现顺序的改写结果。
 */
function scanStatements(source: string): DshEsmEdit[] {
  const edits: DshEsmEdit[] = [];
  let consumed = 0;
  STATEMENT_START.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STATEMENT_START.exec(source)) !== null) {
    const start = match.index + match[1]!.length + match[2]!.length;
    if (start < consumed) continue;
    const edit = parseStatement(source, start, edits.length);
    edits.push(edit);
    consumed = edit.end;
    STATEMENT_START.lastIndex = start + 1;
  }
  return edits;
}

/** 产物文本是否使用 ESM 语法（语句位置的 import/export 声明）。 */
export function looksLikeDshEsm(source: string): boolean {
  return /(?:^|[;{}\n])[ \t]*(?:import(?=[\s{*'"])|export(?=[\s{*]))/.test(source);
}

/**
 * 把一份 ESM 产物文本转成等价 CommonJS 文本。
 * @param source - 产物源码。
 * @param url - 产物取回地址（错误信息用）。
 * @returns 可在 new Function('module','exports','require','process','__lazyImport', ...) 里执行的文本。
 */
export function transpileDshEsm(source: string, url: string): string {
  const chunks: string[] = [
    '"use strict";',
    // 转译产物的默认导入靠 __interopDefault 判定 ESM 命名空间：必须打上标记，
    // 否则 import x from 拿到的是 { default: x } 整个命名空间对象。
    'Object.defineProperty(exports, "__esModule", { value: true });',
    'const __require = require;',
    'const __interopDefault = (loaded) => (loaded && (loaded.__esModule === true || loaded[Symbol.toStringTag] === "Module") && "default" in loaded ? loaded.default : loaded);',
  ];
  try {
    const trailingExports: string[] = [];
    let cursor = 0;
    for (const edit of scanStatements(source)) {
      chunks.push(rewriteDynamicImports(source.slice(cursor, edit.start)));
      chunks.push(edit.text);
      if (edit.trailingExport !== undefined) trailingExports.push(edit.trailingExport);
      cursor = edit.end;
    }
    chunks.push(rewriteDynamicImports(source.slice(cursor)));
    for (const name of trailingExports) chunks.push(`\nexports.${name} = ${name};`);
  } catch (error) {
    throw new Error(`DSH 产物 ${url}：${error instanceof Error ? error.message : String(error)}`);
  }
  return chunks.join('\n');
}

/** 一份产物文本请求的静态模块说明符（import/export ... from 与副作用 import）。 */
export function dshStaticSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  try {
    for (const edit of scanStatements(source)) if (edit.specifier !== undefined) specifiers.add(edit.specifier);
  } catch {
    return [];
  }
  return [...specifiers];
}

/** CommonJS 产物文本里的相对 require 说明符（裸说明符走模块表，不在此列）。 */
export function dshRelativeRequires(source: string): string[] {
  const specifiers = new Set<string>();
  for (const match of source.matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/g)) {
    const specifier = match[2]!;
    if (specifier.startsWith('./') || specifier.startsWith('../')) specifiers.add(specifier);
  }
  return [...specifiers];
}
