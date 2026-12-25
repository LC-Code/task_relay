import { useState } from 'react';
import type { LightboxImage } from '../components/ImageLightbox';
import type { ChatImages } from './useChatImages';

/**
 * 待发送图片灯箱（T-87）：发送前缩略图点击放大——复用 ImageLightbox + 本地 previewUrl，
 * 不新增上传请求。聊天面板输入区与「新建会话」表单两处待发送图格共用本 hook 防漂移。
 *
 * 序列 = 待发送队列中带本地预览 URL 的图（jsdom 等无 object URL 环境回落文件名，不可放大不入列）；
 * 灯箱只读预览（无移除入口），移除仍走图格 × 按钮：removeAt 同步收敛灯箱——
 * 移除当前图 → 下一张顶上（已是末张则关灯箱）；移除当前图之前的 → 当前图左移一位；之后的 → 不动。
 */

export interface PendingImagesLightbox {
  /** 灯箱图片序列（带本地预览 URL 的待发送图） */
  images: LightboxImage[];
  /** 当前图下标（null = 关闭） */
  index: number | null;
  /** 翻页（ImageLightbox onIndexChange 直连） */
  moveTo: (index: number) => void;
  /** 关闭灯箱 */
  close: () => void;
  /** 点击第 i 格缩略图 → 打开灯箱定位该图（无预览 URL 的格子不可放大，静默忽略） */
  openAt: (i: number) => void;
  /** 图格 × 移除 + 灯箱序列同步收敛（规则见组件头注；灯箱未开时等价 removePendingImage） */
  removeAt: (i: number) => void;
}

export function usePendingImagesLightbox(images: ChatImages): PendingImagesLightbox {
  const [index, setIndex] = useState<number | null>(null);
  // 每次渲染从待发送队列派生：移除/入队后序列自动跟随（灯箱开着也不显示已移除图）
  const lightboxImages: LightboxImage[] = images.pendingImages
    .filter((im) => im.previewUrl !== '')
    .map((im) => ({ id: im.id, url: im.previewUrl, alt: im.filename }));

  const openAt = (i: number): void => {
    const im = images.pendingImages[i];
    if (!im?.previewUrl) return;
    setIndex(lightboxImages.findIndex((x) => x.id === im.id));
  };

  const removeAt = (i: number): void => {
    const total = images.pendingImages.length;
    images.removePendingImage(i);
    // 灯箱开着时被移除的图不得继续显示：按下标关系校正当前下标（关灯箱 = 置 null）
    setIndex((cur) => {
      if (cur === null) return null;
      if (i < cur) return cur - 1;
      if (i === cur) return cur < total - 1 ? cur : null;
      return cur;
    });
  };

  return {
    images: lightboxImages,
    index,
    moveTo: (i: number): void => setIndex(i),
    close: (): void => setIndex(null),
    openAt,
    removeAt,
  };
}
