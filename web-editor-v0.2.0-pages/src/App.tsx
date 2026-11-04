import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  parseMarkdownToOutline,
  OutlineNode,
  editNodeText,
  insertSibling,
  insertChild,
  deleteNodeFromMarkdown,
  indentNode,
  outdentNode,
  toggleTaskChecked,
  extractTags,
  nodeHasTag,
  findNthByText,
  flattenTree,
  stripFrontmatter,
} from "./core/outline";
import { Transformer } from "markmap-lib";
import { Markmap } from "markmap-view";

interface VaultFile {
  name: string;
  path: string;
  handle: FileSystemFileHandle;
}

type Mode = "outline" | "mindmap";

/**
 * v0.2.0：Markdown 文本是单一事实来源。
 * 大纲树由文本解析得到（useMemo），一切编辑都是对文本的行操作，
 * 保存直接写回当前文本——不再经过全量序列化重建，空行与标记得以保留。
 * 导图由当前文本渲染，编辑后切换导图即能看到最新内容。
 */
export default function App() {
  const [dirName, setDirName] = useState("");
  const [files, setFiles] = useState<VaultFile[]>([]);
  const [activePath, setActivePath] = useState("");
  const [mdText, setMdText] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("outline");
  const [status, setStatus] = useState("打开一个本地文件夹开始（纯本地，不产生副本）");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [highlightId, setHighlightId] = useState("");
  const [selectedTag, setSelectedTag] = useState("");
  const [saveState, setSaveState] = useState<"saved" | "dirty" | "saving">("saved");
  const [canUndo, setCanUndo] = useState(false);

  const activeHandle = useRef<FileSystemFileHandle | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const mmRef = useRef<Markmap | null>(null);
  const saveTimer = useRef<number | null>(null);
  const mdTextRef = useRef<string | null>(null);
  const savedTextRef = useRef<string | null>(null);
  const historyRef = useRef<string[]>([]);

  const doc = useMemo(() => (mdText === null ? null : parseMarkdownToOutline(mdText)), [mdText]);
  const docRef = useRef(doc);
  docRef.current = doc;
  const tags = useMemo(() => (mdText === null ? [] : extractTags(mdText)), [mdText]);
  const tagMatchIds = useMemo(() => {
    if (!doc || !selectedTag) return new Set<string>();
    return new Set(flattenTree(doc.nodes).filter((n) => nodeHasTag(n, selectedTag)).map((n) => n.id));
  }, [doc, selectedTag]);

  /* ---------- 保存（写回当前文本，不重建格式） ---------- */

  const saveNow = useCallback(async () => {
    const handle = activeHandle.current;
    const text = mdTextRef.current;
    if (!handle || text === null) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    setSaveState("saving");
    try {
      const w = await handle.createWritable({ keepExistingData: false });
      await w.write(text.endsWith("\n") ? text : text + "\n");
      await w.close();
      savedTextRef.current = text;
      setSaveState("saved");
      setStatus("已保存到原文件（本地链接，无副本）");
    } catch (e) {
      setSaveState("dirty");
      setStatus("保存失败：" + String(e));
    }
  }, []);

  const queueSave = useCallback(() => {
    setSaveState("dirty");
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void saveNow(), 500);
  }, [saveNow]);

  /** 应用一次文本变更：记入撤销栈、标记待保存、防抖写回。 */
  const applyMd = useCallback(
    (next: string, msg?: string) => {
      const prev = mdTextRef.current;
      if (prev === next) return;
      if (prev !== null) {
        historyRef.current.push(prev);
        if (historyRef.current.length > 50) historyRef.current.shift();
        setCanUndo(true);
      }
      mdTextRef.current = next;
      setMdText(next);
      if (msg) setStatus(msg);
      queueSave();
    },
    [queueSave]
  );

  const undo = useCallback(() => {
    const prev = historyRef.current.pop();
    if (prev === undefined || prev === mdTextRef.current) return;
    setCanUndo(historyRef.current.length > 0);
    mdTextRef.current = prev;
    setMdText(prev);
    setStatus("已撤销上一步编辑");
    queueSave();
  }, [queueSave]);

  /* ---------- 文件夹与文件 ---------- */

  const openFolder = async () => {
    try {
      const dir = await window.showDirectoryPicker({ mode: "readwrite" });
      setDirName(dir.name);
      const list: VaultFile[] = [];
      await walkDir(dir, "", list, 0);
      list.sort((a, b) => a.path.localeCompare(b.path));
      setFiles(list);
      setStatus(`已打开 ${dir.name}，发现 ${list.length} 个 .md 文件（引用模式，无副本）`);
    } catch {
      /* 用户取消选择 */
    }
  };

  const walkDir = async (
    dir: FileSystemDirectoryHandle,
    prefix: string,
    list: VaultFile[],
    depth: number
  ): Promise<void> => {
    if (depth > 4) return;
    try {
      for await (const [name, handle] of dir.entries()) {
        // 跳过隐藏目录与依赖目录，避免扫进 .obsidian / .git / node_modules
        if (name.startsWith(".") || name === "node_modules") continue;
        const path = prefix ? `${prefix}/${name}` : name;
        try {
          if (handle.kind === "file") {
            if (name.toLowerCase().endsWith(".md")) {
              list.push({ name, path, handle: handle as FileSystemFileHandle });
            }
          } else {
            await walkDir(handle as FileSystemDirectoryHandle, path, list, depth + 1);
          }
        } catch {
          /* 单个条目无权限时跳过，不中断整棵扫描 */
        }
      }
    } catch {
      /* 整个目录无权限时跳过 */
    }
  };

  const openFile = async (f: VaultFile) => {
    // 切文件前先把当前文件的待保存内容写回，避免丢编辑。
    if (mdTextRef.current !== null && mdTextRef.current !== savedTextRef.current) {
      await saveNow();
    }
    try {
      const file = await f.handle.getFile();
      const text = await file.text();
      activeHandle.current = f.handle;
      mdTextRef.current = text;
      savedTextRef.current = text;
      historyRef.current = [];
      setCanUndo(false);
      setActivePath(f.path);
      setMdText(text);
      setCollapsed(new Set());
      setMode("outline");
      setHighlightId("");
      setSelectedTag("");
      setSaveState("saved");
      setStatus(`已打开 ${f.path}`);
    } catch (e) {
      setStatus("读取失败：" + String(e));
    }
  };

  /* ---------- 大纲操作（行操作，文本即事实来源） ---------- */

  const editNode = (node: OutlineNode, text: string) => {
    if (mdTextRef.current === null) return;
    applyMd(editNodeText(mdTextRef.current, node, text));
  };

  const toggleCollapse = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
  };

  const act = (node: OutlineNode, fn: (md: string, n: OutlineNode) => string, msg: string) => {
    if (mdTextRef.current === null) return;
    applyMd(fn(mdTextRef.current, node), msg);
  };

  /* ---------- 思维导图（由当前文本渲染，编辑后实时同步） ---------- */

  useEffect(() => {
    if (mode !== "mindmap" || mdText === null || !svgRef.current) return;
    const svg = svgRef.current;
    let root: ReturnType<typeof Transformer.prototype.transform>["root"] | null = null;
    try {
      root = new Transformer().transform(stripFrontmatter(mdText)).root;
    } catch {
      return;
    }
    if (mmRef.current) {
      try { mmRef.current.destroy(); } catch { /* noop */ }
    }
    mmRef.current = Markmap.create(svg, {}, root);
    const t = window.setTimeout(() => {
      try { mmRef.current?.fit(); } catch { /* noop */ }
    }, 60);

    // 事件委托：监听 svg 根节点，重绘/缩放后依然有效；
    // 重名节点按 DOM 出现顺序取第 occurrence 个大纲节点。
    const onClick = (e: MouseEvent) => {
      const g = (e.target as Element).closest?.("g.markmap-node") as SVGGElement | null;
      if (!g) return;
      e.stopPropagation();
      const text = g.querySelector("text")?.textContent ?? "";
      if (!text || !docRef.current) return;
      const nodes = [...svg.querySelectorAll("g.markmap-node")];
      const idx = nodes.indexOf(g);
      const occurrence = nodes
        .slice(0, idx)
        .filter((n) => n.querySelector("text")?.textContent === text).length;
      const n = findNthByText(docRef.current.nodes, text, occurrence);
      if (n) {
        setHighlightId(n.id);
        setMode("outline");
        setStatus("已从导图定位到大纲节点：" + (n.text || "（空）"));
      }
    };
    svg.addEventListener("click", onClick);
    return () => {
      window.clearTimeout(t);
      svg.removeEventListener("click", onClick);
      if (mmRef.current) {
        try { mmRef.current.destroy(); } catch { /* noop */ }
        mmRef.current = null;
      }
    };
  }, [mode, mdText]);

  /* ---------- 渲染 ---------- */

  const saveLabel =
    saveState === "saved" ? "已保存" : saveState === "saving" ? "保存中…" : "待保存";

  return (
    <div className="app">
      <header className="topbar">
        <button className="btn primary" onClick={() => void openFolder()}>
          {dirName ? "切换文件夹" : "打开本地文件夹"}
        </button>
        <span className="dir-name">{dirName}</span>
        <div className="seg">
          <button className={"seg-btn" + (mode === "outline" ? " active" : "")} onClick={() => setMode("outline")}>
            大纲
          </button>
          <button className={"seg-btn" + (mode === "mindmap" ? " active" : "")} onClick={() => setMode("mindmap")}>
            思维导图
          </button>
        </div>
        <button className="btn" onClick={undo} disabled={!canUndo} title="撤销上一步编辑">
          撤销
        </button>
        <button className="btn" onClick={() => void saveNow()} disabled={saveState === "saved" || mdText === null}>
          保存
        </button>
        <span className={"save-state " + saveState}>{saveLabel}</span>
      </header>

      <div className="main">
        <aside className="sidebar">
          <div className="sidebar-title">本地 vault（引用）</div>
          {files.length === 0 ? (
            <div className="empty-tip">点击「打开本地文件夹」，选一个含 .md 的目录</div>
          ) : (
            <ul className="file-list">
              {files.map((f) => (
                <li
                  key={f.path}
                  className={"file-item" + (f.path === activePath ? " active" : "")}
                  onClick={() => void openFile(f)}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <path d="M14 2v6h6" />
                  </svg>
                  <span className="file-name">{f.path}</span>
                </li>
              ))}
            </ul>
          )}
          {tags.length > 0 && (
            <>
              <div className="sidebar-title">当前文件标签</div>
              <div className="tag-list">
                {tags.map((t) => (
                  <button
                    key={t}
                    className={"tag-chip" + (selectedTag === t ? " active" : "")}
                    onClick={() => setSelectedTag(selectedTag === t ? "" : t)}
                    title={selectedTag === t ? "点击取消筛选" : "点击高亮含此标签的节点"}
                  >
                    #{t}
                  </button>
                ))}
              </div>
              {selectedTag && (
                <div className="tag-note">
                  已高亮 {tagMatchIds.size} 个含 #{selectedTag} 的节点，再点一次取消。
                </div>
              )}
            </>
          )}
        </aside>

        <section className="workspace">
          {!doc ? (
            <div className="welcome">
              <h1>幕布类 Web 编辑器</h1>
              <p>MD ⇄ 大纲 ⇄ 思维导图，编辑自动写回原文件。</p>
              <p className="sub">文件以引用方式读取（Obsidian vault 理念）：不在浏览器里复制副本，直接读写你本地文件夹中的 .md。</p>
              <p className="sub">需要 Chrome / Edge 桌面浏览器。</p>
            </div>
          ) : mode === "outline" ? (
            <OutlineTree
              doc={doc}
              collapsed={collapsed}
              highlightId={highlightId}
              tagMatchIds={tagMatchIds}
              hasTagFilter={selectedTag !== ""}
              onToggle={toggleCollapse}
              onEdit={editNode}
              onToggleTask={(n) => act(n, toggleTaskChecked, "任务状态已切换")}
              onInsertSibling={(n) => act(n, (md, x) => insertSibling(md, x), "已新增同级节点")}
              onInsertChild={(n) => act(n, (md, x) => insertChild(md, x), "已新增子级节点")}
              onDelete={(n) => act(n, deleteNodeFromMarkdown, "已删除节点及其子节点，可点撤销恢复")}
              onIndent={(n) => act(n, indentNode, "已缩进")}
              onOutdent={(n) => act(n, outdentNode, "已减少缩进")}
            />
          ) : (
            <div className="mindmap-wrap">
              <svg ref={svgRef} className="mm-svg" />
            </div>
          )}
        </section>
      </div>

      <footer className="statusbar">
        <span>{status}</span>
        <span className="hint">大纲：双击编辑 · 箭头折叠 · 行尾按钮新增/删除/缩进 · 导图中点击节点可定位回大纲</span>
      </footer>
    </div>
  );
}

/* ================= 大纲树 ================= */

interface TreeProps {
  doc: ReturnType<typeof parseMarkdownToOutline>;
  collapsed: Set<string>;
  highlightId: string;
  tagMatchIds: Set<string>;
  hasTagFilter: boolean;
  onToggle: (id: string) => void;
  onEdit: (node: OutlineNode, text: string) => void;
  onToggleTask: (node: OutlineNode) => void;
  onInsertSibling: (node: OutlineNode) => void;
  onInsertChild: (node: OutlineNode) => void;
  onDelete: (node: OutlineNode) => void;
  onIndent: (node: OutlineNode) => void;
  onOutdent: (node: OutlineNode) => void;
}

function OutlineTree(props: TreeProps) {
  return (
    <ul className="tree">
      {props.doc.nodes.map((n) => (
        <NodeItem key={n.id} node={n} {...props} />
      ))}
    </ul>
  );
}

function NodeItem({
  node,
  collapsed,
  highlightId,
  tagMatchIds,
  hasTagFilter,
  onToggle,
  onEdit,
  onToggleTask,
  onInsertSibling,
  onInsertChild,
  onDelete,
  onIndent,
  onOutdent,
}: Omit<TreeProps, "doc"> & { node: OutlineNode }) {
  const hasChildren = node.children.length > 0;
  const isCollapsed = collapsed.has(node.id);
  const isTagMatch = tagMatchIds.has(node.id);

  const commitEdit = (el: HTMLElement) => {
    const text = (el.textContent ?? "").trim();
    el.removeAttribute("contenteditable");
    el.classList.remove("editing");
    if (text !== node.text) onEdit(node, text);
    else el.textContent = node.text;
  };

  const startEdit = (el: HTMLElement) => {
    el.setAttribute("contenteditable", "true");
    el.classList.add("editing");
    el.focus();
    const sel = window.getSelection();
    if (sel) sel.selectAllChildren(el);
    el.onblur = () => commitEdit(el);
    el.onkeydown = (ke) => {
      // 代码块内 Enter 换行（Ctrl+Enter 提交）；其余节点 Enter 提交。
      if (ke.key === "Enter" && (node.type !== "code" || ke.ctrlKey || ke.metaKey)) {
        ke.preventDefault();
        el.blur();
      }
      if (ke.key === "Escape") {
        el.textContent = node.text;
        el.blur();
      }
    };
  };

  return (
    <li
      className={
        "item" +
        (highlightId === node.id ? " is-highlight" : "") +
        (isTagMatch ? " is-tag-match" : "") +
        (hasTagFilter && !isTagMatch ? " is-dimmed" : "")
      }
    >
      <div className="row">
        <span
          className={"fold" + (hasChildren ? " foldable" : "")}
          onClick={() => hasChildren && onToggle(node.id)}
        >
          {hasChildren ? (isCollapsed ? "▸" : "▾") : "·"}
        </span>
        {node.type === "task" && (
          <button
            className="task-check"
            title={node.checked ? "标记为未完成" : "标记为已完成"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleTask(node);
            }}
          >
            {node.checked ? "☑" : "☐"}
          </button>
        )}
        <span
          className={"label" + (node.type === "task" && node.checked ? " done" : "")}
          contentEditable={false}
          suppressContentEditableWarning
          title={node.type === "task" ? (node.checked ? "任务（已完成）" : "任务") : undefined}
          onDoubleClick={(e) => startEdit(e.currentTarget)}
        >
          {node.text || "（空）"}
        </span>
        <span className="row-actions" onClick={(e) => e.stopPropagation()}>
          <button title="新增同级节点" onClick={() => onInsertSibling(node)}>＋同级</button>
          <button title="新增子级节点" onClick={() => onInsertChild(node)}>＋子级</button>
          <button title="缩进（标题降一级）" onClick={() => onIndent(node)}>→</button>
          <button title="减少缩进（标题升一级）" onClick={() => onOutdent(node)}>←</button>
          <button title="删除节点及其子节点（可撤销）" onClick={() => onDelete(node)}>✕</button>
        </span>
      </div>
      {hasChildren && !isCollapsed && (
        <ul className="tree sub">
          {node.children.map((c) => (
            <NodeItem
              key={c.id}
              node={c}
              collapsed={collapsed}
              highlightId={highlightId}
              tagMatchIds={tagMatchIds}
              hasTagFilter={hasTagFilter}
              onToggle={onToggle}
              onEdit={onEdit}
              onToggleTask={onToggleTask}
              onInsertSibling={onInsertSibling}
              onInsertChild={onInsertChild}
              onDelete={onDelete}
              onIndent={onIndent}
              onOutdent={onOutdent}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
