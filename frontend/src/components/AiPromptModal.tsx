import { useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import type { Instance } from '../types'
import { Button, Modal, copyText } from './ui'

function buildPrompt(instance: Instance, host: string): string {
  const user = instance.ssh_user || 'root'
  if (instance.runtime === 'windows') {
    return `协助我操作 Windows 实例 ${instance.name}。
桌面地址 ${instance.desktop_url}
登录账号 ${user}
通过平台桌面操作。使用我已经授权的会话，先核对环境，再执行当前任务。不要索要或回显密码。`
  }

  const port = instance.ssh_port || 22
  const count = instance.gpu_ids.length
  const gpu = instance.gpu_summary || (count ? `${count} 张 GPU` : '纯 CPU')
  return `协助我操作算力实例 ${instance.name}。

SSH 命令 ssh -p ${port} ${user}@${host}
算力 ${gpu}
工作目录 /data
公共数据 /datasets

只连接以上实例。优先复用已授权的 SSH 连接和本机专用密钥。若需要添加公钥，先确认目标和本机环境，不覆盖已有密钥或 SSH 配置。
先核对状态。GPU 任务用 nvidia-smi 检查实例规格，按任务需求选择卡数，启动后核对占用。
配置服务自启时，先用 706-service status 查看已有服务。用 706-service enable 服务名 -- 前台命令 注册，按需 start，随后核对 status 和 logs。disable 取消自启，stop 停止进程。
训练只使用我提供的数据集。代码、权重和日志写入 /data，可将 Loss 追加到 /data/loss.jsonl。
只汇报结果、错误和需要我决定的事项。删除数据前确认，不回显密码或密钥。`
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 border border-line bg-canvas px-2.5 py-2">
      <div className="text-[10px] text-faint">{label}</div>
      <div className="mono mt-0.5 truncate text-[11px] text-fg" title={value}>
        {value}
      </div>
    </div>
  )
}

export function AiPromptModal({ instance, onClose }: { instance: Instance; onClose: () => void }) {
  const host = instance.ssh_host || window.location.hostname
  const prompt = buildPrompt(instance, host)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <Modal title="AI 提示词接入" onClose={onClose} width="max-w-3xl">
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <Info label="实例" value={instance.name} />
          <Info label="算力" value={instance.gpu_summary || (instance.gpu_ids.length ? `${instance.gpu_ids.length}× GPU` : '纯 CPU')} />
          <Info label="连接" value={instance.runtime === 'windows' ? 'Windows 桌面' : `${instance.ssh_user || 'root'}@${host}:${instance.ssh_port}`} />
        </div>
        <div className="flex justify-end">
          <Button
            variant="primary"
            onClick={async () => setCopied(await copyText(prompt))}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? '已复制' : '复制提示词'}
          </Button>
        </div>
        <pre className="mono max-h-[58dvh] overflow-y-auto whitespace-pre-wrap break-words border border-line bg-canvas p-3 text-[11px] leading-relaxed text-fg">
          {prompt}
        </pre>
      </div>
    </Modal>
  )
}
