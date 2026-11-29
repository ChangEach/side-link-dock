// 分类拖拽：把 sourceId 移动到 targetId 的 before/after 位置
export function reorderCategories(categories, sourceId, targetId, position) {
  if (sourceId === targetId) return categories;
  const from = categories.findIndex((c) => c.id === sourceId);
  if (from < 0) return categories;

  const next = [...categories];
  const [item] = next.splice(from, 1);
  const toIndex = next.findIndex((c) => c.id === targetId);
  if (toIndex < 0) return categories;

  next.splice(toIndex + (position === 'after' ? 1 : 0), 0, item);
  return next;
}

// 导航拖拽：从 sourceCategory 取出项，插入到 targetCategory 中 targetId 的 before/after
// targetId 为 null 表示放到目标分类末尾
export function moveNavItem(navItems, itemId, targetCategory, targetId, position) {
  const from = navItems.findIndex((item) => item.id === itemId);
  if (from < 0) return navItems;

  const next = [...navItems];
  const [item] = next.splice(from, 1);
  const moved = { ...item, category: targetCategory };

  let insertAt;
  if (targetId == null) {
    let last = -1;
    next.forEach((entry, index) => {
      if (entry.category === targetCategory) last = index;
    });
    // 目标分类已有项：插到其末尾；空分类：追加到数组末尾
    insertAt = last >= 0 ? last + 1 : next.length;
  } else {
    const index = next.findIndex((entry) => entry.id === targetId);
    if (index < 0) {
      insertAt = next.length;
    } else {
      insertAt = index + (position === 'after' ? 1 : 0);
    }
  }

  next.splice(insertAt, 0, moved);
  return next;
}
