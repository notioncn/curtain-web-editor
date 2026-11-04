/**
 * 大纲核心数据模型：Markdown ⇄ 大纲树 双向转换。v0.2.0（Web 端）
 * 纯 TypeScript，零依赖（不依赖 Obsidian / DOM）。
 *
 * v0.2.0 相对 v0.1.0 的改动（对应验证报告 P0/P1）：
 *  - 标题挂载：列表 / 段落 / 代码块挂到最近的标题下，不再平铺为顶层节点，
 *    大纲树层级与 markmap 按原文渲染的层级一致。
 *  - Tab 缩进：Tab 按一个缩进级（2 空格）计，不再把 Tab 子项打平成同级。
 *  - 原位序列化：serialize 不再全量重建（丢空行、统一标记），而是在原行上
 *    只替换节点文本，保留空行、列表标记、有序分隔符与 frontmatter 原文。
 *    结构操作（新增/删除/缩进）改为行操作，同样只动相关行。
 *  - 行操作：edit / insertSibling / insertChild / delete / indent / outdent，
 *    供 UI 直接对 Markdown 文本做手术，文本是单一事实来源。
 *  - 标签：frontmatter tags + 行内 #tag 提取，供标签视图使用。
 *  - 围栏结束行按 trim 后判断，缩进围栏也能闭合；删除死代码。
 */

export type OutlineNodeType =
  | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
  | "list"        // 无序列表
  | "ordered"     // 有序列表
  | "task"        // 任务项 - [ ] / - [x]
  | "text"        // 普通段落
  | "code";       // 围栏代码块

export interface OutlineNode {
  /** 树路径索引，如 "0.2.1"；每轮解析重建，用于视图状态跟踪 */
  id: string;
  /** 纯文本（去除 Markdown 标记后，供显示与匹配） */
  text: string;
  /** 原始行文本（含标记，用于无损序列化） */
  raw: string;
  type: OutlineNodeType;
  /** 源文件行号（0 起） */
  line: number;
  /** 有序列表序号（type=ordered 时有效） */
  order?: number;
  /** 任务完成态（type=task 时有效） */
  checked?: boolean;
  children: OutlineNode[];
}

export interface OutlineDoc {
  /** 顶层节点 */
  nodes: OutlineNode[];
  /** 全部源行（保留原始文本，供定位与差异） */
  lines: string[];
  /** 源 Markdown 全文 */
  source: string;
}

/* ------------------------------------------------------------------ */
/* 解析：Markdown → OutlineDoc                                          */
/* ------------------------------------------------------------------ */

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const UL_RE = /^(\s*)([-*+])\s+(?=\S)(.*)$/;
const OL_RE = /^(\s*)(\d+)[.)]\s+(?=\S)(.*)$/;
const TASK_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const FENCE_RE = /^```|^~~~/;

/** 缩进深度：Tab 按一个缩进级（2 空格）计，2 空格为一级。 */
function indentDepth(indent: string): number {
  const expanded = indent.replace(/\t/g, "  ");
  return 1 + Math.floor(expanded.length / 2);
}

export function parseMarkdownToOutline(md: string): OutlineDoc {
  const lines = md.split("\n");
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = []; // 列表/内容栈
  const headingStack: OutlineNode[] = []; // 标题链栈
  let inFrontmatter = lines[0]?.trim() === "---";

  /** 弹出到指定深度的列表栈 */
  function trimStack(depth: number) {
    while (stack.length > depth) stack.pop();
  }

  /** 挂载节点：优先挂到列表栈顶，否则挂到最近标题下，否则为顶层。 */
  function attach(node: OutlineNode) {
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else if (headingStack.length > 0) {
      headingStack[headingStack.length - 1].children.push(node);
    } else {
      roots.push(node);
    }
    stack.push(node);
  }

  let inFence = false;
  let fenceBuf: string[] = [];
  let fenceLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];

    // 跳过 YAML frontmatter（保留在 lines 供序列化回写）
    if (inFrontmatter) {
      if (i > 0 && raw.trim() === "---") inFrontmatter = false;
      continue;
    }

    // 围栏代码块整块收成一个节点（结束行按 trim 判断，缩进围栏也能闭合）
    if (inFence) {
      fenceBuf.push(raw);
      if (FENCE_RE.test(raw.trim())) {
        inFence = false;
        const node: OutlineNode = {
          id: "__",
          text: fenceBuf.join("\n"),
          raw: fenceBuf.join("\n"),
          type: "code",
          line: fenceLine,
          children: [],
        };
        attach(node);
        fenceBuf = [];
      }
      continue;
    }
    if (FENCE_RE.test(raw.trim())) {
      inFence = true;
      fenceBuf = [raw];
      fenceLine = i;
      continue;
    }

    const empty = raw.trim() === "";
    if (empty) continue;

    // 任务项（优先于无序列表）
    let m = raw.match(TASK_RE);
    if (m) {
      const depth = indentDepth(m[1]);
      trimStack(depth - 1);
      const node: OutlineNode = {
        id: "__",
        text: m[3].trim(),
        raw,
        type: "task",
        checked: m[2].toLowerCase() === "x",
        line: i,
        children: [],
      };
      attach(node);
      continue;
    }

    // 标题
    m = raw.match(HEADING_RE);
    if (m) {
      const level = m[1].length;
      const type = ("h" + level) as OutlineNodeType;
      trimStack(0);
      stack.length = 0;
      // 标题链：弹出层级 >= 当前标题的，父级取链尾
      while (headingStack.length && headingLevel(headingStack[headingStack.length - 1].type) >= level) {
        headingStack.pop();
      }
      const node: OutlineNode = {
        id: "__",
        text: m[2].trim(),
        raw,
        type,
        line: i,
        children: [],
      };
      const parent = headingStack[headingStack.length - 1] ?? null;
      if (parent) parent.children.push(node);
      else roots.push(node);
      headingStack.push(node);
      continue;
    }

    // 无序列表
    m = raw.match(UL_RE);
    if (m) {
      const depth = indentDepth(m[1]);
      trimStack(depth - 1);
      const node: OutlineNode = {
        id: "__",
        text: m[3].trim(),
        raw,
        type: "list",
        line: i,
        children: [],
      };
      attach(node);
      continue;
    }

    // 有序列表
    m = raw.match(OL_RE);
    if (m) {
      const depth = indentDepth(m[1]);
      trimStack(depth - 1);
      const node: OutlineNode = {
        id: "__",
        text: m[3].trim(),
        raw,
        type: "ordered",
        order: parseInt(m[2], 10),
        line: i,
        children: [],
      };
      attach(node);
      continue;
    }

    // 普通段落
    {
      trimStack(0);
      const node: OutlineNode = {
        id: "__",
        text: raw.trim(),
        raw,
        type: "text",
        line: i,
        children: [],
      };
      attach(node);
    }
  }

  if (inFence && fenceBuf.length) {
    // 未闭合围栏也保留
    const node: OutlineNode = {
      id: "__",
      text: fenceBuf.join("\n"),
      raw: fenceBuf.join("\n"),
      type: "code",
      line: fenceLine,
      children: [],
    };
    attach(node);
  }

  assignIds(roots);
  return { nodes: roots, lines, source: md };
}

function assignIds(roots: OutlineNode[]) {
  const walk = (nodes: OutlineNode[], prefix: string) => {
    nodes.forEach((n, i) => {
      n.id = prefix === "" ? String(i) : `${prefix}.${i}`;
      walk(n.children, n.id);
    });
  };
  walk(roots, "");
}

export function headingLevel(type: OutlineNodeType): number {
  const m = /^h([1-6])$/.exec(type);
  return m ? parseInt(m[1], 10) : 0;
}

/* ------------------------------------------------------------------ */
/* 序列化：原位写回（只替换节点文本，保留其余行原文）                     */
/* ------------------------------------------------------------------ */

/** 由节点原始行推导行前缀，替换文本后拼回。保留缩进、标记与分隔符。 */
export function buildNodeLine(node: OutlineNode, text: string): string {
  const lvl = headingLevel(node.type);
  if (lvl > 0) return `${"#".repeat(lvl)} ${text}`;
  const raw = node.raw.split("\n")[0] ?? "";
  if (node.type === "task") {
    const prefix = /^(\s*[-*+]\s+\[[ xX]\]\s+)/.exec(raw)?.[1];
    if (prefix) {
      return prefix.replace(/\[[ xX]\]/, `[${node.checked ? "x" : " "}]`) + text;
    }
    return `- [${node.checked ? "x" : " "}] ${text}`;
  }
  if (node.type === "ordered") {
    const m = /^(\s*)(\d+)([.)])(\s+)/.exec(raw);
    if (m) return `${m[1]}${node.order ?? parseInt(m[2], 10)}${m[3]}${m[4]}${text}`;
    return `${node.order ?? 1}. ${text}`;
  }
  if (node.type === "list") {
    const prefix = /^(\s*[-*+]\s+)/.exec(raw)?.[1];
    return (prefix ?? "- ") + text;
  }
  // text：保留行首缩进
  const indent = /^(\s*)/.exec(raw)?.[1] ?? "";
  return indent + text;
}

/** 树重建序列化（兜底：行号不可用时使用，行为与 v0.1.0 一致）。 */
function serializeTreeFallback(doc: OutlineDoc): string {
  const out: string[] = [];
  const walk = (nodes: OutlineNode[], baseIndent: number) => {
    for (const n of nodes) {
      const lvl = headingLevel(n.type);
      if (lvl > 0) {
        out.push(`${"#".repeat(lvl)} ${n.text}`);
        walk(n.children, 0);
        continue;
      }
      const indent = "  ".repeat(baseIndent);
      switch (n.type) {
        case "task":
          out.push(`${indent}- [${n.checked ? "x" : " "}] ${n.text}`);
          break;
        case "ordered":
          out.push(`${indent}${n.order ?? 1}. ${n.text}`);
          break;
        case "code":
          out.push(n.raw);
          break;
        case "text":
          out.push(`${indent}${n.text}`);
          break;
        default:
          out.push(`${indent}- ${n.text}`);
      }
      walk(n.children, n.type === "code" ? 0 : baseIndent + 1);
    }
  };
  walk(doc.nodes, 0);
  const frontmatter = extractFrontmatter(doc.source);
  return (frontmatter ? frontmatter + "\n" : "") + out.join("\n") + "\n";
}

export function serializeOutlineToMarkdown(doc: OutlineDoc): string {
  const all = flattenTree(doc.nodes);
  if (all.length === 0) {
    // 无节点时原样保留全文（含 frontmatter / 空行），只补末尾换行。
    if (!doc.source) return "\n";
    return doc.source.endsWith("\n") ? doc.source : doc.source + "\n";
  }
  // 任一节点行号越界 → 兜底重建，避免丢数据。
  for (const n of all) {
    if (n.line < 0 || n.line >= doc.lines.length) return serializeTreeFallback(doc);
    if (n.type === "code" && n.line + n.raw.split("\n").length > doc.lines.length + 1) {
      return serializeTreeFallback(doc);
    }
  }
  const lines = [...doc.lines];
  let offset = 0; // 代码块行数变化导致后续行号的偏移
  for (const n of all) {
    const line = n.line + offset;
    if (n.type === "code") {
      const oldLen = n.raw.split("\n").length;
      const newBlock = n.text.split("\n");
      lines.splice(line, oldLen, ...newBlock);
      offset += newBlock.length - oldLen;
    } else {
      lines[line] = buildNodeLine(n, n.text);
    }
  }
  const out = lines.join("\n");
  return out.endsWith("\n") ? out : out + "\n";
}

/** 提取文档开头的 YAML frontmatter 原文（含 --- 边界）；无则返回 null */
export function extractFrontmatter(md: string): string | null {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(md);
  return m ? m[0].trimEnd() : null;
}

/** 去掉 frontmatter 后剩余的 Markdown（供导图渲染）。 */
export function stripFrontmatter(md: string): string {
  const fm = extractFrontmatter(md);
  return fm ? md.slice(fm.length).replace(/^\r?\n/, "") : md;
}

/* ------------------------------------------------------------------ */
/* 行操作：对 Markdown 文本做手术，文本是单一事实来源                    */
/* ------------------------------------------------------------------ */

/** 节点子树占用的最大行号（含代码块多行）。 */
export function subtreeEndLine(node: OutlineNode): number {
  let end = node.line;
  for (const d of flattenTree([node])) {
    const dEnd = d.type === "code" ? d.line + d.raw.split("\n").length - 1 : d.line;
    if (dEnd > end) end = dEnd;
  }
  return end;
}

/** 节点子树占用的全部行号（已排序去重），供删除/缩进使用。 */
export function subtreeLineSet(node: OutlineNode): number[] {
  const set = new Set<number>();
  for (const d of flattenTree([node])) {
    if (d.type === "code") {
      const len = d.raw.split("\n").length;
      for (let i = 0; i < len; i++) set.add(d.line + i);
    } else {
      set.add(d.line);
    }
  }
  return [...set].sort((a, b) => a - b);
}

function leadingIndent(raw: string): string {
  return /^(\s*)/.exec(raw)?.[1] ?? "";
}

/** 为新节点构造一行：同级/子级时沿用节点的类型与缩进。 */
function newNodeLine(node: OutlineNode, text: string, asChild: boolean): string {
  const lvl = headingLevel(node.type);
  if (lvl > 0) {
    if (asChild) {
      // 标题的子级：下一级标题（已是 h6 时退为列表项）
      return lvl < 6 ? `${"#".repeat(lvl + 1)} ${text}` : `- ${text}`;
    }
    return `${"#".repeat(lvl)} ${text}`;
  }
  const indent = leadingIndent(node.raw);
  const childIndent = asChild ? indent + "  " : indent;
  if (node.type === "task") return `${childIndent}- [ ] ${text}`;
  if (node.type === "ordered") return `${childIndent}${asChild ? 1 : (node.order ?? 1) + 1}. ${text}`;
  if (node.type === "list") return `${childIndent}- ${text}`;
  // text / code：子级与同级都用列表项承载
  return `${childIndent}- ${text}`;
}

/** 仅改节点文本（保留前缀/空行/其余行）。 */
export function editNodeText(md: string, node: OutlineNode, newText: string): string {
  const lines = md.split("\n");
  if (node.line < 0 || node.line >= lines.length) return md;
  const updated: OutlineNode = { ...node, text: newText };
  if (node.type === "code") {
    const oldLen = node.raw.split("\n").length;
    lines.splice(node.line, oldLen, ...newText.split("\n"));
  } else {
    lines[node.line] = buildNodeLine(updated, newText);
  }
  return lines.join("\n");
}

/** 切换任务完成态（仅改复选框字符）。 */
export function toggleTaskChecked(md: string, node: OutlineNode): string {
  if (node.type !== "task") return md;
  return editNodeText(md, { ...node, checked: !node.checked }, node.text);
}

/** 在节点子树末尾后插入一个同级新节点。 */
export function insertSibling(md: string, node: OutlineNode, text = "新节点"): string {
  const lines = md.split("\n");
  const at = subtreeEndLine(node) + 1;
  lines.splice(at, 0, newNodeLine(node, text, false));
  return lines.join("\n");
}

/** 在节点行后插入一个子级新节点（标题节点插在标题行后，内容挂到标题下）。 */
export function insertChild(md: string, node: OutlineNode, text = "新节点"): string {
  const lines = md.split("\n");
  const at = node.type === "code" ? subtreeEndLine(node) + 1 : node.line + 1;
  lines.splice(at, 0, newNodeLine(node, text, true));
  return lines.join("\n");
}

/** 删除节点及其子树占用的行（空行保留，避免误删段落分隔）。 */
export function deleteNodeFromMarkdown(md: string, node: OutlineNode): string {
  const lines = md.split("\n");
  const remove = new Set(subtreeLineSet(node));
  return lines.filter((_, i) => !remove.has(i)).join("\n");
}

function shiftLines(lines: string[], indices: number[], delta: 1 | -1): string[] {
  const set = new Set(indices);
  return lines.map((line, i) => {
    if (!set.has(i)) return line;
    if (delta === 1) return "  " + line;
    if (line.startsWith("  ")) return line.slice(2);
    if (line.startsWith("\t")) return line.slice(1);
    if (line.startsWith(" ")) return line.slice(1);
    return line;
  });
}

/** 缩进：标题降一级（h6 封顶），其余节点子树整体 +2 空格。 */
export function indentNode(md: string, node: OutlineNode): string {
  const lines = md.split("\n");
  const lvl = headingLevel(node.type);
  if (lvl > 0) {
    if (lvl >= 6 || node.line >= lines.length) return md;
    lines[node.line] = `#${lines[node.line]}`;
    return lines.join("\n");
  }
  return shiftLines(lines, subtreeLineSet(node), 1).join("\n");
}

/** 减少缩进：标题升一级（h1 封顶），其余节点子树整体 -2 空格（顶格不动）。 */
export function outdentNode(md: string, node: OutlineNode): string {
  const lines = md.split("\n");
  const lvl = headingLevel(node.type);
  if (lvl > 0) {
    if (lvl <= 1 || node.line >= lines.length) return md;
    lines[node.line] = lines[node.line].replace(/^#/, "");
    return lines.join("\n");
  }
  return shiftLines(lines, subtreeLineSet(node), -1).join("\n");
}

/* ------------------------------------------------------------------ */
/* 标签：frontmatter tags + 行内 #tag                                   */
/* ------------------------------------------------------------------ */

function parseFrontmatterTags(fm: string): string[] {
  const tags: string[] = [];
  const body = fm.replace(/^---\r?\n/, "").replace(/\r?\n---\r?\n?$/, "");
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*tags?\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest.startsWith("[")) {
      // tags: [a, b] / tags: ["a", 'b']
      for (const part of rest.replace(/^\[|\]$/g, "").split(",")) {
        const t = part.trim().replace(/^["']|["']$/g, "");
        if (t) tags.push(t);
      }
    } else if (rest) {
      for (const part of rest.split(",")) {
        const t = part.trim().replace(/^["']|["']$/g, "");
        if (t) tags.push(t);
      }
    } else {
      // tags:\n  - a\n  - b
      for (let j = i + 1; j < lines.length; j++) {
        const item = /^\s*-\s+(.+)$/.exec(lines[j]);
        if (!item) break;
        const t = item[1].trim().replace(/^["']|["']$/g, "");
        if (t) tags.push(t);
      }
    }
  }
  return tags;
}

/** 提取全部标签：frontmatter 在前，行内 #tag 在后，去重保序。跳过代码块与 frontmatter 正文。 */
export function extractTags(md: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (t: string) => {
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  const fm = extractFrontmatter(md);
  if (fm) parseFrontmatterTags(fm).forEach(push);
  const lines = md.split("\n");
  let inFrontmatter = lines[0]?.trim() === "---";
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (inFrontmatter) {
      if (i > 0 && raw.trim() === "---") inFrontmatter = false;
      continue;
    }
    if (FENCE_RE.test(raw.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const re = /(?:^|\s)#([\p{L}\p{N}_][\p{L}\p{N}_-]*)/gu;
    for (const m of raw.matchAll(re)) push(m[1]);
  }
  return out;
}

/** 文本中是否含有该行内标签（#tag 后须为分隔符或行尾）。 */
export function nodeHasTag(node: OutlineNode, tag: string): boolean {
  const re = new RegExp(`(?:^|\\s)#${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_-])`, "u");
  return re.test(node.text);
}

/* ------------------------------------------------------------------ */
/* 树工具：遍历 / 查找 / 扁平化                                         */
/* ------------------------------------------------------------------ */

export function flattenTree(nodes: OutlineNode[]): OutlineNode[] {
  const acc: OutlineNode[] = [];
  const walk = (ns: OutlineNode[]) => ns.forEach((n) => { acc.push(n); walk(n.children); });
  walk(nodes);
  return acc;
}

export function findByLine(nodes: OutlineNode[], line: number): OutlineNode | null {
  for (const n of flattenTree(nodes)) {
    if (n.line === line) return n;
  }
  return null;
}

/** 按文本找到第一个匹配节点（用于导图 ⇄ 大纲联动定位）。 */
export function findByText(nodes: OutlineNode[], text: string): OutlineNode | null {
  return findNthByText(nodes, text, 0);
}

/** 按文本找到第 occurrence（0 起）个匹配节点：重名节点按出现顺序定位。 */
export function findNthByText(nodes: OutlineNode[], text: string, occurrence: number): OutlineNode | null {
  const t = text.trim();
  let seen = 0;
  for (const n of flattenTree(nodes)) {
    if (n.text.trim() === t) {
      if (seen === occurrence) return n;
      seen++;
    }
  }
  return null;
}
