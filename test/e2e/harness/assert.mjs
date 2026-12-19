// CAR Desktop e2e · 几何 / 可见性断言助手
/** 元素几何 + 可见性快照（不靠「DOM 文本在」判断——「DOM 断言绿、屏上不可见」类缺陷只能靠几何抓） */
export async function rectOf(api, sel) {
  return api.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return { sel: ${JSON.stringify(sel)}, present: false, visible: false, w: 0, h: 0 };
    const r = el.getBoundingClientRect();
    const visible = (el.checkVisibility ? el.checkVisibility() : true) && r.width > 0 && r.height > 0;
    return { sel: ${JSON.stringify(sel)}, present: true, visible, w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top) };
  })()`)
}

/** 可见性断言：present && checkVisibility && 宽高超过阈值 */
export async function expectVisible(api, sel, { minW = 20, minH = 8 } = {}) {
  const r = await rectOf(api, sel)
  return { ...r, ok: r.present === true && r.visible === true && r.w >= minW && r.h >= minH }
}