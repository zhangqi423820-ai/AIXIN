/**
 * 手机式按住拖拽上下滑动 + 惯性阻尼（兼容点击、输入与图片预览）
 * 自动作用于 .chat-feed / .scroll-view / [data-drag-scroll] 等可滚动容器
 */
export function installGlobalDragScroll(): () => void {
  let activeEl: HTMLElement | null = null;
  let startY = 0;
  let startScrollTop = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocity = 0;
  let dragging = false;
  let suppressClickUntil = 0;
  let rafId: number | null = null;

  function stopInertia() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function findScrollable(target: EventTarget | null): HTMLElement | null {
    let cur = target instanceof HTMLElement ? target : null;
    while (cur && cur !== document.body) {
      if (
        cur.classList.contains("chat-feed") ||
        cur.classList.contains("scroll-view") ||
        cur.hasAttribute("data-drag-scroll")
      ) {
        if (cur.scrollHeight > cur.clientHeight + 2) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function isInteractive(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return Boolean(
      target.closest("button, input, textarea, select, a, label, .titlebar, .resize-grip, .ctx-menu")
    );
  }

  function onMouseDown(e: MouseEvent) {
    if (e.button !== 0) return;
    if (isInteractive(e.target)) return;
    const scroller = findScrollable(e.target);
    if (!scroller) return;

    stopInertia();
    activeEl = scroller;
    startY = e.clientY;
    lastY = e.clientY;
    lastTime = performance.now();
    startScrollTop = scroller.scrollTop;
    velocity = 0;
    dragging = false;
  }

  function onMouseMove(e: MouseEvent) {
    if (!activeEl) return;
    const dy = e.clientY - startY;
    if (!dragging && Math.abs(dy) > 5) {
      dragging = true;
      document.body.classList.add("is-drag-scrolling");
    }
    if (!dragging) return;

    e.preventDefault();
    activeEl.scrollTop = startScrollTop - dy;

    const now = performance.now();
    const dt = Math.max(8, now - lastTime);
    const instantV = (lastY - e.clientY) / dt; // px per ms
    velocity = velocity * 0.6 + instantV * 0.4;
    lastY = e.clientY;
    lastTime = now;
  }

  function onMouseUp() {
    if (!activeEl) return;
    const el = activeEl;
    const wasDragging = dragging;
    activeEl = null;
    dragging = false;
    document.body.classList.remove("is-drag-scrolling");

    if (wasDragging) {
      suppressClickUntil = performance.now() + 180;
      let v = velocity * 16; // px per frame
      if (Math.abs(v) > 0.6) {
        const step = () => {
          el.scrollTop += v;
          v *= 0.92;
          if (Math.abs(v) > 0.35) {
            rafId = requestAnimationFrame(step);
          } else {
            rafId = null;
          }
        };
        rafId = requestAnimationFrame(step);
      }
    }
  }

  function onClickCapture(e: MouseEvent) {
    if (performance.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  document.addEventListener("mousedown", onMouseDown, { passive: true });
  window.addEventListener("mousemove", onMouseMove, { passive: false });
  window.addEventListener("mouseup", onMouseUp, { passive: true });
  window.addEventListener("blur", onMouseUp, { passive: true });
  document.addEventListener("click", onClickCapture, true);

  return () => {
    stopInertia();
    document.removeEventListener("mousedown", onMouseDown);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("blur", onMouseUp);
    document.removeEventListener("click", onClickCapture, true);
    document.body.classList.remove("is-drag-scrolling");
  };
}
