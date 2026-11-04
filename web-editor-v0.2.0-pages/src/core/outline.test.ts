import { describe, it, expect } from "vitest";
import {
  parseMarkdownToOutline,
  serializeOutlineToMarkdown,
  flattenTree,
  findByText,
  findByLine,
  findNthByText,
  editNodeText,
  insertSibling,
  insertChild,
  deleteNodeFromMarkdown,
  indentNode,
  outdentNode,
  toggleTaskChecked,
  extractTags,
  stripFrontmatter,
} from "./outline";

const SAMPLE = `---
title: 幕布验证
tags: [test]
---

# 项目计划

## 目标

- 验证 MD 转大纲
- 验证大纲转导图
  - 子项一
  - 子项二

## 任务清单

- [x] 已完成
- [ ] 待办任务

# 附录

\`\`\`js
const a = 1;
\`\`\`

普通段落文字
`;

describe("parseMarkdownToOutline（v0.1.0 回归）", () => {
  it("frontmatter 保留在 lines 中，但不进入节点树", () => {
    const doc = parseMarkdownToOutline(SAMPLE);
    expect(doc.lines.length).toBeGreaterThan(20);
    const texts = flattenTree(doc.nodes).map((n) => n.text);
    expect(texts).not.toContain("title: 幕布验证");
    expect(texts).toContain("项目计划");
  });

  it("标题按层级嵌套：h2 挂到 h1 下", () => {
    const doc = parseMarkdownToOutline(SAMPLE);
    const h1 = doc.nodes.filter((n) => n.type === "h1");
    expect(h1.length).toBe(2);
    const plan = h1.find((n) => n.text === "项目计划")!;
    expect(plan.children.map((c) => c.text)).toContain("目标");
    expect(plan.children.map((c) => c.text)).toContain("任务清单");
  });

  it("列表按缩进嵌套成树，任务项带 checked", () => {
    const doc = parseMarkdownToOutline(SAMPLE);
    const all = flattenTree(doc.nodes);
    const taskDone = all.find((n) => n.type === "task" && n.text === "已完成");
    expect(taskDone?.checked).toBe(true);
    const taskTodo = all.find((n) => n.type === "task" && n.text === "待办任务");
    expect(taskTodo?.checked).toBe(false);
    const parent = all.find((n) => n.text === "验证大纲转导图");
    expect(parent?.children.map((c) => c.text)).toContain("子项一");
  });

  it("代码块整块保留为单节点", () => {
    const doc = parseMarkdownToOutline(SAMPLE);
    const code = flattenTree(doc.nodes).find((n) => n.type === "code");
    expect(code).toBeDefined();
    expect(code!.text).toContain("const a = 1");
  });

  it("节点携带源行号，findByLine 可定位", () => {
    const doc = parseMarkdownToOutline(SAMPLE);
    const node = findByText(doc.nodes, "待办任务")!;
    expect(node.line).toBeGreaterThan(0);
    const same = findByLine(doc.nodes, node.line);
    expect(same?.text).toBe("待办任务");
  });
});

describe("parseMarkdownToOutline（v0.2.0：标题挂载与 Tab）", () => {
  it("列表/段落挂到最近标题下，不再平铺为顶层", () => {
    const doc = parseMarkdownToOutline("# H1\n\n- a\n  - b\n\n## H2\n\n- c\n\n段落\n");
    expect(doc.nodes.map((n) => n.text)).toEqual(["H1"]);
    const h1 = doc.nodes[0];
    expect(h1.children.map((c) => c.text)).toContain("a");
    const h2 = h1.children.find((c) => c.text === "H2")!;
    expect(h2.children.map((c) => c.text)).toContain("c");
    expect(h2.children.map((c) => c.text)).toContain("段落");
    const a = h1.children.find((c) => c.text === "a")!;
    expect(a.children.map((c) => c.text)).toEqual(["b"]);
  });

  it("Tab 缩进按一级计，子项不再打平", () => {
    const doc = parseMarkdownToOutline("- a\n\t- tabchild\n- b\n");
    const a = doc.nodes.find((n) => n.text === "a")!;
    expect(a.children.map((c) => c.text)).toEqual(["tabchild"]);
    expect(doc.nodes.map((n) => n.text)).toEqual(["a", "b"]);
  });

  it("无标题时列表仍为顶层", () => {
    const doc = parseMarkdownToOutline("- a\n- b\n");
    expect(doc.nodes.map((n) => n.text)).toEqual(["a", "b"]);
  });
});

describe("serializeOutlineToMarkdown 往返（原位写回）", () => {
  it("编辑文本后序列化并再解析，改动生效、结构保留", () => {
    const doc = parseMarkdownToOutline(SAMPLE);
    const node = findByText(doc.nodes, "验证 MD 转大纲")!;
    node.text = "验证 MD 转大纲（已改）";
    const out = serializeOutlineToMarkdown(doc);
    const doc2 = parseMarkdownToOutline(out);
    const texts = flattenTree(doc2.nodes).map((n) => n.text);
    expect(texts).toContain("验证 MD 转大纲（已改）");
    expect(texts).toContain("项目计划");
    expect(texts).toContain("已完成");
    const h1 = doc2.nodes.filter((n) => n.type === "h1");
    expect(h1.map((n) => n.text)).toEqual(["项目计划", "附录"]);
  });

  it("空文档 / 纯列表文档不报错", () => {
    const d1 = parseMarkdownToOutline("");
    expect(d1.nodes.length).toBe(0);
    const listMd = "- a\n- b\n  - b1\n- c\n";
    const d2 = parseMarkdownToOutline(listMd);
    expect(d2.nodes.length).toBe(3);
    const out = serializeOutlineToMarkdown(d2);
    expect(out).toContain("- a");
    expect(out).toContain("  - b1");
  });

  it("未编辑时序列化与原文一致（空行与标记保留）", () => {
    const md = "# Title\n\n* star\n1) paren\n\n> quote\n\n---\n";
    const doc = parseMarkdownToOutline(md);
    expect(serializeOutlineToMarkdown(doc)).toBe(md);
  });

  it("只改一行文本时其余行原样不动", () => {
    const md = "# T\n\n* keep\n- old\n\ntail\n";
    const doc = parseMarkdownToOutline(md);
    const node = findByText(doc.nodes, "old")!;
    const out = editNodeText(md, node, "new");
    expect(out).toBe("# T\n\n* keep\n- new\n\ntail\n");
  });
});

describe("行操作", () => {
  it("insertSibling / insertChild / delete", () => {
    const md = "# H\n\n- a\n  - a1\n- b\n";
    const doc = parseMarkdownToOutline(md);
    const a = findByText(doc.nodes, "a")!;
    const withSibling = insertSibling(md, a, "a2");
    expect(withSibling).toContain("- a\n  - a1\n- a2\n- b");
    const withChild = insertChild(md, a, "a-child");
    expect(withChild).toContain("- a\n  - 新节点".replace("新节点", "a-child"));
    const deleted = deleteNodeFromMarkdown(md, a);
    expect(deleted).toBe("# H\n\n- b\n");
  });

  it("标题子级为下一级标题，列表子级为缩进项", () => {
    const md = "# H\n\n- a\n";
    const doc = parseMarkdownToOutline(md);
    const h = findByText(doc.nodes, "H")!;
    expect(insertChild(md, h, "sub")).toContain("# H\n## sub\n");
  });

  it("indent / outdent：标题升降级，列表加减缩进", () => {
    const md = "## H\n\n- a\n  - b\n";
    const doc = parseMarkdownToOutline(md);
    const h = findByText(doc.nodes, "H")!;
    expect(outdentNode(md, h)).toContain("# H");
    expect(indentNode(md, h)).toContain("### H");
    const a = findByText(doc.nodes, "a")!;
    const indented = indentNode(md, a);
    expect(indented).toContain("  - a");
    expect(indented).toContain("    - b");
    expect(outdentNode(indented, parseMarkdownToOutline(indented).nodes.flatMap((n) => flattenTree([n])).find((n) => n.text === "a")!)).toContain("- a");
  });

  it("toggleTaskChecked 只改复选框", () => {
    const md = "- [ ] todo\n- [x] done\n";
    const doc = parseMarkdownToOutline(md);
    const todo = findByText(doc.nodes, "todo")!;
    expect(toggleTaskChecked(md, todo)).toBe("- [x] todo\n- [x] done\n");
  });

  it("findNthByText 按出现顺序定位重名节点", () => {
    const doc = parseMarkdownToOutline("- a\n- a\n- a\n");
    expect(findNthByText(doc.nodes, "a", 1)?.line).toBe(1);
    expect(findNthByText(doc.nodes, "a", 2)?.line).toBe(2);
    expect(findNthByText(doc.nodes, "a", 3)).toBeNull();
  });
});

describe("标签", () => {
  it("frontmatter tags（数组/列表两种写法）+ 行内 #tag，去重保序，跳过代码块", () => {
    const md = "---\ntags:\n  - alpha\n  - beta\n---\n\n# T #work\n\n- item #work #todo\n\n```\n#notatag\n```\n";
    expect(extractTags(md)).toEqual(["alpha", "beta", "work", "todo"]);
  });

  it("stripFrontmatter 去掉 frontmatter 供导图使用", () => {
    expect(stripFrontmatter("---\ntitle: x\n---\n# T\n")).toBe("# T\n");
    expect(stripFrontmatter("# T\n")).toBe("# T\n");
  });
});
