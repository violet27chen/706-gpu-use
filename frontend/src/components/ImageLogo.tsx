import ubuntuLogo from 'devicon/icons/ubuntu/ubuntu-original.svg'
import centosLogo from 'devicon/icons/centos/centos-original.svg'
import rockyLogo from 'devicon/icons/rockylinux/rockylinux-original.svg'
import windowsLogo from 'devicon/icons/windows11/windows11-original.svg'
import pytorchLogo from 'devicon/icons/pytorch/pytorch-original.svg'
import tensorflowLogo from 'devicon/icons/tensorflow/tensorflow-original.svg'
import dockerLogo from 'devicon/icons/docker/docker-original.svg'
import pythonLogo from 'devicon/icons/python/python-original.svg'
import linuxLogo from 'devicon/icons/linux/linux-original.svg'
import huggingfaceLogo from '@lobehub/icons-static-svg/icons/huggingface-color.svg'
import nvidiaLogo from '@lobehub/icons-static-svg/icons/nvidia-color.svg'
import vllmLogo from '@lobehub/icons-static-svg/icons/vllm-color.svg'
import ollamaLogo from '@lobehub/icons-static-svg/icons/ollama.svg'
import yoloLogo from '../assets/yolo.svg'

export type ImageIconKey =
  | 'yolo'
  | 'ubuntu'
  | 'centos'
  | 'rockylinux'
  | 'windows'
  | 'pytorch'
  | 'tensorflow'
  | 'huggingface'
  | 'nvidia'
  | 'vllm'
  | 'ollama'
  | 'python'
  | 'linux'
  | 'docker'

interface LogoMeta {
  key: ImageIconKey
  label: string
  src: string
  monoInvert?: boolean
}

export const ICON_OPTIONS: LogoMeta[] = [
  { key: 'yolo', label: 'YOLO / Ultralytics', src: yoloLogo },
  { key: 'ubuntu', label: 'Ubuntu', src: ubuntuLogo },
  { key: 'centos', label: 'CentOS', src: centosLogo },
  { key: 'rockylinux', label: 'Rocky Linux', src: rockyLogo },
  { key: 'windows', label: 'Windows', src: windowsLogo },
  { key: 'pytorch', label: 'PyTorch', src: pytorchLogo },
  { key: 'tensorflow', label: 'TensorFlow', src: tensorflowLogo },
  { key: 'huggingface', label: 'Hugging Face', src: huggingfaceLogo },
  { key: 'nvidia', label: 'NVIDIA / CUDA', src: nvidiaLogo },
  { key: 'vllm', label: 'vLLM', src: vllmLogo },
  { key: 'ollama', label: 'Ollama', src: ollamaLogo, monoInvert: true },
  { key: 'python', label: 'Python', src: pythonLogo },
  { key: 'linux', label: 'Linux', src: linuxLogo },
  { key: 'docker', label: 'Docker / 通用', src: dockerLogo },
]

const LOGO_MAP: Record<string, LogoMeta> = Object.fromEntries(
  ICON_OPTIONS.map((item) => [item.key, item]),
)

export function inferIconKey(imageRef?: string): ImageIconKey {
  const text = (imageRef || '').toLowerCase()
  if (text.includes('dockurr/windows')) return 'windows'
  if (text.includes('yolo') || text.includes('ultralytics')) return 'yolo'
  if (text.includes('vllm')) return 'vllm'
  if (text.includes('ollama')) return 'ollama'
  if (text.includes('huggingface') || text.includes('transformers')) return 'huggingface'
  if (text.includes('pytorch') || text.includes('torch')) return 'pytorch'
  if (text.includes('tensorflow') || text.includes('tf-')) return 'tensorflow'
  if (text.includes('nvidia') || text.includes('cuda') || text.includes('cudnn')) return 'nvidia'
  if (text.includes('centos')) return 'centos'
  if (text.includes('rocky')) return 'rockylinux'
  if (text.includes('ubuntu') || text.includes('desktop')) return 'ubuntu'
  if (text.includes('python') || text.includes('conda') || text.includes('anaconda')) return 'python'
  if (text.includes('debian') || text.includes('alpine') || text.includes('linux')) {
    return 'linux'
  }
  return 'docker'
}

export function ImageLogo({
  iconKey,
  imageRef,
  size = 20,
  className = '',
}: {
  iconKey?: string
  imageRef?: string
  size?: number
  className?: string
}) {
  const resolved = (iconKey && LOGO_MAP[iconKey]) || LOGO_MAP[inferIconKey(imageRef)] || LOGO_MAP.docker
  return (
    <img
      src={resolved.src}
      alt={resolved.label}
      title={resolved.label}
      width={size}
      height={size}
      loading="lazy"
      draggable={false}
      className={`shrink-0 object-contain select-none ${resolved.monoInvert ? 'logo-mono-invert' : ''} ${className}`}
      style={{ width: size, height: size }}
    />
  )
}
