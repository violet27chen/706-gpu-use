import type { ImageResource } from '../types'

export type ImageCategoryKey =
  | 'os'
  | 'yolo'
  | 'frameworks'
  | 'llm'
  | 'robotics'
  | 'cuda'
  | 'custom'

export interface ImageCategoryMeta {
  key: ImageCategoryKey
  label: string
  shortLabel: string
}

export const IMAGE_CATEGORIES: ImageCategoryMeta[] = [
  { key: 'os', label: '基础系统 / 桌面', shortLabel: '系统/桌面' },
  { key: 'yolo', label: 'YOLO 视觉', shortLabel: 'YOLO' },
  { key: 'frameworks', label: '深度学习框架', shortLabel: '深度学习' },
  { key: 'llm', label: '大模型训练与推理', shortLabel: '大模型' },
  { key: 'robotics', label: '机器人 / 具身智能', shortLabel: '机器人' },
  { key: 'cuda', label: 'CUDA / Python 环境', shortLabel: 'CUDA/Py' },
  { key: 'custom', label: '自定义 / 实例打包', shortLabel: '自定义' },
]

export function getImageCategory(img: Pick<ImageResource, 'source' | 'image_ref' | 'name'>): ImageCategoryKey {
  if (img.source === 'committed' || img.source === 'custom') {
    return 'custom'
  }
  const text = `${img.image_ref || ''} ${img.name || ''}`.toLowerCase()
  if (text.includes('yolo') || text.includes('ultralytics')) return 'yolo'
  if (text.includes('lerobot') || text.includes('/ros:') || text.includes('ros 1') || text.includes('ros 2')) {
    return 'robotics'
  }
  if (
    text.includes('vllm') ||
    text.includes('sglang') ||
    text.includes('ollama') ||
    text.includes('llamafactory') ||
    text.includes('llama-factory') ||
    text.includes('transformers') ||
    text.includes('peft')
  ) {
    return 'llm'
  }
  if (text.includes('pytorch') || text.includes('tensorflow') || text.includes('paddle')) {
    return 'frameworks'
  }
  if (text.includes('nvidia/cuda') || text.includes('cuda') || text.includes('miniconda') || text.includes('python')) {
    return 'cuda'
  }
  if (
    text.includes('ubuntu') ||
    text.includes('dockurr/windows') ||
    text.includes('centos') ||
    text.includes('rockylinux') ||
    text.includes('rocky') ||
    text.includes('almalinux') ||
    text.includes('desktop')
  ) {
    return 'os'
  }
  return 'custom'
}

export function groupImagesByCategory(
  items: ImageResource[],
): Array<{ meta: ImageCategoryMeta; items: ImageResource[] }> {
  const buckets = new Map<ImageCategoryKey, ImageResource[]>()
  for (const item of items) {
    const key = getImageCategory(item)
    const list = buckets.get(key)
    if (list) list.push(item)
    else buckets.set(key, [item])
  }
  return IMAGE_CATEGORIES.map((meta) => ({
    meta,
    items: buckets.get(meta.key) ?? [],
  })).filter((g) => g.items.length > 0)
}
