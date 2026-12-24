import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';

/**
 * 灯箱视图交互（ImageLightbox 与 ArtifactsGallery 灯箱共用）：
 * 缩放（滚轮 ctrl / 按钮 / 双击 / 双指捏合）+ 平移（放大后拖拽）+ 滑动翻页手势。
 *
 * 坐标系：tx/ty 为图片中心相对灯箱根元素中心的位移（px），scale 为缩放倍数；
 * 变换合成 `translate(tx,ty) scale(s)`——锚定缩放公式：保持图像点 p=(v-t)/s 落在视口点 v，
 * 则 t' = v - (s'/s)·(v - t)。
 */

/** 缩放上限（Windows 照片查看器同量级；再大无细节可看且易迷失）；灯箱控件禁用态据此判定 */
export const LIGHTBOX_MAX_SCALE = 6;
const MAX_SCALE = LIGHTBOX_MAX_SCALE;
/** 滚轮翻页累计阈值(px)：滚轮/触控板一次物理滚动通常 40~120px */
const WHEEL_STEP_PX = 100;
/** 滚轮(ctrl)+/按钮单次缩放步进倍率 */
const ZOOM_WHEEL_FACTOR = 1.2;
const ZOOM_BUTTON_FACTOR = 1.5;
/** 双击放大目标倍率 */
const DBLCLICK_SCALE = 2.5;
/** 触摸滑动翻页最小横向位移(px) 与判定「有位移」的 slop(px) */
const SWIPE_STEP_PX = 50;
const TOUCH_SLOP_PX = 10;
/** 手势位移后抑制一次 click 的时间窗(ms)：滑动/平移后浏览器补发 click 防误触遮罩关闭 */
const CLICK_SUPPRESS_WINDOW_MS = 700;

interface Anchor {
  x: number;
  y: number;
}

interface Transform {
  scale: number;
  tx: number;
  ty: number;
}

const IDENTITY: Transform = { scale: 1, tx: 0, ty: 0 };

type Gesture =
  | { kind: 'none' }
  /** 单指拖拽平移（scale > 1 时） */
  | { kind: 'pan'; startPtr: Anchor; startTx: number; startTy: number; moved: boolean }
  /** 单指滑动翻页（scale = 1 时；抬起时按位移判定是否翻页） */
  | { kind: 'swipe'; start: Anchor; moved: boolean }
  /** 双指捏合缩放（以起始中点为锚跟随两指） */
  | { kind: 'pinch'; dist0: number; mid0: Anchor; s0: number; t0: Transform };

const dist = (a: Anchor, b: Anchor): number => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Anchor, b: Anchor): Anchor => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

export interface UseLightboxViewResult {
  /** 当前缩放倍率（1 = 原始大小） */
  scale: number;
  /** 是否存在非恒等变换（缩放或平移中）——调用方据此让位给专属视觉（如画廊滑动过渡类） */
  hasTransform: boolean;
  /** 平移/捏合跟随中（图片 transform 过渡关闭、光标 grabbing） */
  isDragging: boolean;
  /** 按倍率缩放；anchor 为视口 client 坐标（null = 灯箱中心），缩放后该点下的图像内容不动 */
  zoomBy: (factor: number, anchor?: Anchor | null) => void;
  /** 按钮/键盘步进缩放（中心锚定）：dir 1 放大 / -1 缩小 */
  zoomStep: (dir: 1 | -1) => void;
  /** 双击切换：已放大 → 复位，否则放大到 DBLCLICK_SCALE（锚定点击点） */
  toggleAt: (anchor?: Anchor | null) => void;
  /** 复位到 100% 居中 */
  reset: () => void;
  /** 消费「手势位移后需抑制一次 click」标记（真 = 本次 click 为手势余波，调用方应忽略） */
  consumeMovedClick: () => boolean;
  /** 关闭判定：click 命中遮罩/stage 空白处才关闭。pointer capture 激活时 e.target 会被
   *  重定向到捕获元素（根节点），故用 elementFromPoint 命中测试；无布局环境（jsdom）回落 e.target */
  isBackdropClick: (e: ReactMouseEvent<HTMLDivElement>) => boolean;
  /** 展开到灯箱根元素：平移/捏合/滑动翻页手势 */
  rootProps: {
    onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => void;
  };
  /** 展开到当前图 <img>：ref（量取布局尺寸做平移边界钳制）+ 变换样式 + 双击缩放 */
  imgProps: {
    ref: (el: HTMLImageElement | null) => void;
    style: CSSProperties;
    onDoubleClick: (e: React.MouseEvent<HTMLImageElement>) => void;
  };
}

/**
 * 灯箱视图状态与手势。`resetKey` 变化（切图/关灯箱）时复位缩放；
 * `onSwipe` 在 scale=1 的单指横滑抬起且位移达标时回调（dir 1 下一张 / -1 上一张）。
 */
export function useLightboxView(
  rootRef: RefObject<HTMLDivElement | null>,
  resetKey: unknown,
  onSwipe?: (dir: 1 | -1) => void,
): UseLightboxViewResult {
  const [view, setView] = useState<Transform>(IDENTITY);
  const [isDragging, setDragging] = useState(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const imgElRef = useRef<HTMLImageElement | null>(null);
  const ptrs = useRef(new Map<number, Anchor>());
  const gesture = useRef<Gesture>({ kind: 'none' });
  const suppress = useRef<{ at: number; moved: boolean }>({ at: 0, moved: false });
  const onSwipeRef = useRef(onSwipe);
  onSwipeRef.current = onSwipe;

  // 切图/关灯箱 → 缩放与平移复位（新图从 100% 开始看）
  useEffect(() => {
    setView(IDENTITY);
    setDragging(false);
  }, [resetKey]);

  /** 视口 client 坐标 → 灯箱中心坐标系（jsdom 无布局时 rect 全 0，等价原值传入，测试仍确定） */
  const toLocal = useCallback(
    (a: Anchor): Anchor => {
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return a;
      return { x: a.x - rect.left - rect.width / 2, y: a.y - rect.top - rect.height / 2 };
    },
    [rootRef],
  );

  /** 平移边界钳制：图片缩放后超出视口的每一侧最多露一半（jsdom 无布局尺寸 → 不钳制） */
  const clampPan = useCallback((t: Transform): Transform => {
    const img = imgElRef.current;
    const root = rootRef.current;
    if (!img || !root) return t;
    const maxTx = Math.max(0, (img.offsetWidth * t.scale - root.clientWidth) / 2);
    const maxTy = Math.max(0, (img.offsetHeight * t.scale - root.clientHeight) / 2);
    if (maxTx <= 0 && maxTy <= 0) return t;
    return { ...t, tx: clamp(t.tx, -maxTx, maxTx), ty: clamp(t.ty, -maxTy, maxTy) };
  }, [rootRef]);

  const applyZoom = useCallback(
    (nextScaleRaw: number, anchor?: Anchor | null): void => {
      const cur = viewRef.current;
      const nextScale = clamp(nextScaleRaw, 1, MAX_SCALE);
      if (nextScale === cur.scale) return;
      if (nextScale === 1) {
        setView(IDENTITY);
        return;
      }
      let next: Transform = { scale: nextScale, tx: cur.tx, ty: cur.ty };
      if (anchor) {
        // 锚定缩放：anchor 视口点下的图像内容缩放后仍在原位
        const v = toLocal(anchor);
        const k = nextScale / cur.scale;
        next = {
          scale: nextScale,
          tx: v.x - k * (v.x - cur.tx),
          ty: v.y - k * (v.y - cur.ty),
        };
      }
      setView(clampPan(next));
    },
    [clampPan, toLocal],
  );

  const zoomBy = useCallback(
    (factor: number, anchor?: Anchor | null): void => applyZoom(viewRef.current.scale * factor, anchor),
    [applyZoom],
  );
  const zoomStep = useCallback(
    (dir: 1 | -1): void => zoomBy(dir === 1 ? ZOOM_BUTTON_FACTOR : 1 / ZOOM_BUTTON_FACTOR, null),
    [zoomBy],
  );
  const toggleAt = useCallback(
    (anchor?: Anchor | null): void => {
      if (viewRef.current.scale > 1) setView(IDENTITY);
      else applyZoom(DBLCLICK_SCALE, anchor);
    },
    [applyZoom],
  );
  const reset = useCallback((): void => setView(IDENTITY), []);
  const consumeMovedClick = useCallback((): boolean => {
    const s = suppress.current;
    if (s.moved && Date.now() - s.at < CLICK_SUPPRESS_WINDOW_MS) {
      s.moved = false;
      return true;
    }
    return false;
  }, []);

  const isBackdropClick = useCallback((e: ReactMouseEvent<HTMLDivElement>): boolean => {
    // jsdom 无 elementFromPoint（调用即抛 TypeError）→ 回落 e.target（其无 capture 重定向问题）
    const hit =
      typeof document.elementFromPoint === 'function'
        ? (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)
        : null;
    const target = (hit ?? e.target) as HTMLElement;
    return target.classList.contains('lightbox') || target.classList.contains('lightbox-stage');
  }, []);

  const setPtr = (e: ReactPointerEvent<HTMLDivElement>): Anchor => {
    const p = { x: e.clientX, y: e.clientY };
    ptrs.current.set(e.pointerId, p);
    // 返回副本作手势基线：move 会原地更新 Map 内对象，共享引用会让位移恒为 0
    return { ...p };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    // 交互控件（按钮等）不进手势、不捕获：pointer capture 会把后续 click/dblclick 重定向到
    // 捕获元素（根节点），按钮的 onClick 与图片双击将收不到原生事件（仅真实浏览器如此，jsdom 不实现捕获）
    if ((e.target as HTMLElement).closest('button, a, input, textarea, select')) return;
    // 仅在需要跨界跟踪的手势（放大后平移 / 双指捏合）时捕获；scale=1 的点击/滑动不捕获，
    // 让 click 自然定位到图片或遮罩（关闭判定见组件 onClick 的命中测试）
    const pinchStart = ptrs.current.size === 1;
    if (viewRef.current.scale > 1 || pinchStart) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* jsdom/老浏览器无实现时降级：不捕获，事件随冒泡范围内跟踪 */
      }
    }
    const p = setPtr(e);
    if (ptrs.current.size === 1) {
      gesture.current =
        viewRef.current.scale > 1
          ? { kind: 'pan', startPtr: p, startTx: viewRef.current.tx, startTy: viewRef.current.ty, moved: false }
          : { kind: 'swipe', start: p, moved: false };
    } else if (ptrs.current.size === 2) {
      // 第二指落下：滑动/平移手势升级为捏合（以此刻两指状态为基准；中点转灯箱中心坐标系）
      const [a, b] = [...ptrs.current.values()];
      gesture.current = { kind: 'pinch', dist0: dist(a, b), mid0: toLocal(midpoint(a, b)), s0: viewRef.current.scale, t0: { ...viewRef.current } };
      setDragging(true);
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const p = ptrs.current.get(e.pointerId);
    if (!p) return; // 悬停移动（无按下）不参与手势
    p.x = e.clientX;
    p.y = e.clientY;
    const g = gesture.current;
    if (g.kind === 'pinch' && ptrs.current.size >= 2) {
      const [a, b] = [...ptrs.current.values()];
      const nextScale = clamp((g.s0 * dist(a, b)) / g.dist0, 1, MAX_SCALE);
      if (nextScale === 1) {
        setView(IDENTITY);
        return;
      }
      // 起始中点 mid0 处的图像点跟随当前两指中点移动（缩放 + 平移一体）
      const px = (g.mid0.x - g.t0.tx) / g.s0;
      const py = (g.mid0.y - g.t0.ty) / g.s0;
      const m = toLocal(midpoint(a, b));
      setView(clampPan({ scale: nextScale, tx: m.x - nextScale * px, ty: m.y - nextScale * py }));
    } else if (g.kind === 'pan' && ptrs.current.size === 1) {
      g.moved = true;
      setDragging(true);
      setView(
        clampPan({
          scale: viewRef.current.scale,
          tx: g.startTx + (p.x - g.startPtr.x),
          ty: g.startTy + (p.y - g.startPtr.y),
        }),
      );
    } else if (g.kind === 'swipe') {
      if (dist(p, g.start) > TOUCH_SLOP_PX) g.moved = true;
    }
  };

  const endPointer = (e: ReactPointerEvent<HTMLDivElement>): void => {
    ptrs.current.delete(e.pointerId);
    const g = gesture.current;
    if (g.kind === 'pinch') {
      if (ptrs.current.size === 1) {
        // 一指先抬：剩余指针转为平移/滑动基线（副本防别名；moved=true 防捏合余波触发误判）
        const rest = { ...[...ptrs.current.values()][0] };
        gesture.current =
          viewRef.current.scale > 1
            ? { kind: 'pan', startPtr: rest, startTx: viewRef.current.tx, startTy: viewRef.current.ty, moved: true }
            : { kind: 'swipe', start: rest, moved: true };
      } else if (ptrs.current.size === 0) {
        gesture.current = { kind: 'none' };
        if (viewRef.current.scale <= 1) setView(IDENTITY);
      }
      setDragging(false);
      suppress.current = { at: Date.now(), moved: true };
    } else if (g.kind === 'pan') {
      if (ptrs.current.size === 0) gesture.current = { kind: 'none' };
      setDragging(false);
      if (g.moved) suppress.current = { at: Date.now(), moved: true };
    } else if (g.kind === 'swipe') {
      const dx = e.clientX - g.start.x;
      const dy = e.clientY - g.start.y;
      // moved 兜底：无 move 事件的快速轻扫（down→up）按终点位移判定
      const moved = g.moved || Math.hypot(dx, dy) > TOUCH_SLOP_PX;
      if (ptrs.current.size === 0) {
        if (Math.abs(dx) >= SWIPE_STEP_PX && Math.abs(dx) > Math.abs(dy)) onSwipeRef.current?.(dx < 0 ? 1 : -1);
        gesture.current = { kind: 'none' };
      }
      if (moved) suppress.current = { at: Date.now(), moved: true };
    }
  };

  const rootProps = useMemo(
    () => ({
      onPointerDown,
      onPointerUp: endPointer,
      onPointerCancel: endPointer,
      onPointerMove,
    }),
    // 手势处理器只读 ref，构造一次即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const imgStyle = useMemo<CSSProperties>(
    () => ({
      transform: view === IDENTITY || (view.scale === 1 && view.tx === 0 && view.ty === 0) ? undefined : `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`,
      // 拖拽/捏合跟手（无过渡）；松手后其余缩放变化走 CSS 平滑过渡
      transition: isDragging ? 'none' : undefined,
      cursor: view.scale > 1 ? (isDragging ? 'grabbing' : 'grab') : undefined,
    }),
    [view, isDragging],
  );
  const imgProps = useMemo(
    () => ({
      ref: (el: HTMLImageElement | null): void => {
        imgElRef.current = el;
      },
      style: imgStyle,
      onDoubleClick: (e: ReactMouseEvent<HTMLImageElement>): void => toggleAt({ x: e.clientX, y: e.clientY }),
    }),
    [imgStyle, toggleAt],
  );

  return {
    scale: view.scale,
    hasTransform: view.scale !== 1 || view.tx !== 0 || view.ty !== 0,
    isDragging,
    zoomBy,
    zoomStep,
    toggleAt,
    reset,
    consumeMovedClick,
    isBackdropClick,
    rootProps,
    imgProps,
  };
}

export interface UseLightboxWheelHandlers {
  /** 滚轮翻页（dir 1 下一张 / -1 上一张） */
  onStep: (dir: 1 | -1) => void;
  /** ctrl/cmd+滚轮缩放（anchor 为光标视口坐标；factor >1 放大） */
  onZoomAt: (anchor: Anchor, factor: number) => void;
}

/**
 * 灯箱滚轮（原生 non-passive 监听——React 合成 wheel 是被动的，preventDefault 无效）：
 * 普通滚轮累计位移达阈值翻页（触控板横向 deltaX 主导同样支持）；
 * ctrl/cmd+滚轮（含触控板捏合手势派生的 ctrl+wheel）改为以光标为锚缩放；
 * 一律 preventDefault 阻止穿透滚动/浏览器页面缩放。
 */
export function useLightboxWheel(
  rootRef: RefObject<HTMLDivElement | null>,
  active: boolean,
  handlers: UseLightboxWheelHandlers,
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  useEffect(() => {
    if (!active) return undefined;
    const el = rootRef.current;
    if (!el) return undefined;
    let accum = 0;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        handlersRef.current.onZoomAt({ x: e.clientX, y: e.clientY }, e.deltaY < 0 ? ZOOM_WHEEL_FACTOR : 1 / ZOOM_WHEEL_FACTOR);
        return;
      }
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      accum += delta;
      if (Math.abs(accum) >= WHEEL_STEP_PX) {
        handlersRef.current.onStep(accum > 0 ? 1 : -1);
        accum = 0;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [active, rootRef]);
}
