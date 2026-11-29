// 书签数据层：把浏览器书签树读成可渲染的结构，并提供下钻/展平辅助。
// 书签是只读的，不写入 storage。
//
// 路径语义：path 是从「合并根层」开始的文件夹 id 数组。浏览器书签树顶层通常有
// "书签栏"、"其他书签"等根节点，我们把它们的子项合并成一个逻辑根层，
// 因此下钻路径的第一个 id 指向合并根层里的某个文件夹。

export const BOOKMARKS_CATEGORY_ID = '__bookmarks__';

// 读取并规范化书签树：过滤空文件夹，保留 {id,title,url?,children?}
export async function loadBookmarkTree() {
  if (typeof chrome === 'undefined' || !chrome.bookmarks || !chrome.bookmarks.getTree) return null;
  let roots;
  try {
    roots = await chrome.bookmarks.getTree();
  } catch (error) {
    console.error('[bookmarks] getTree 失败', error);
    return null;
  }
  const clean = (node) => {
    if (!node) return null;
    // 关键：clean 对空文件夹返回 null，必须过滤掉，否则 children 里会残留 null，
    // 后续 toRenderItems 读 node.id 就会抛 Cannot read properties of null。
    const children = (node.children || []).map(clean).filter(Boolean);
    if (node.url) return { id: node.id, title: node.title || node.url, url: node.url };
    if (!children.length) return null;
    return { id: node.id, title: node.title || '未命名文件夹', children };
  };
  const cleaned = roots.map(clean).filter(Boolean);
  if (!cleaned.length) return null;
  return cleaned;
}

// 合并根层：把"书签栏""其他书签"等根节点的子项拼成一个逻辑层
function rootChildren(nodes) {
  const merged = [];
  for (const root of nodes) {
    if (root.children) merged.push(...root.children);
  }
  return merged;
}

// 从合并根层按 path 下钻，返回 { children, titles }
// titles 是路径上各文件夹的标题，供面包屑使用；path 无效返回 null
export function resolveFolder(nodes, path) {
  let list = rootChildren(nodes);
  const titles = [];
  for (const id of path || []) {
    const node = list.find((item) => item.id === id);
    if (!node || !node.children) return null;
    titles.push(node.title);
    list = node.children;
  }
  return { children: list, titles };
}

// 展平所有书签（含路径标题），用于全局搜索；不去重（同一网址多份各算一条）
export function flattenBookmarks(nodes) {
  const out = [];
  const walk = (list, pathTitles) => {
    for (const node of list) {
      if (!node) continue;
      if (node.url) {
        out.push({ ...node, pathTitles: [...pathTitles] });
      } else if (node.children) {
        walk(node.children, [...pathTitles, node.title]);
      }
    }
  };
  walk(rootChildren(nodes), []);
  return out;
}

// 把节点映射成可渲染项。folder 项无 url，供下钻；bookmark 项可打开。
export function toRenderItems(children) {
  return (children || []).filter(Boolean).map((node) => ({
    id: String(node.id),
    title: node.title,
    url: node.url || null,
    isFolder: !node.url,
    rawId: node.id,
  }));
}
