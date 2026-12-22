import { useEffect, type ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import { Button, CopyButton, PageHeader } from '../components/ui'
import type { PageId } from '../components/Sidebar'

const SECTIONS = [
  { id: 'overview', label: '概览与配额' },
  { id: 'instances', label: '新建与连接实例' },
  { id: 'storage-lease', label: '数据与租期' },
  { id: 'multi-gpu', label: '多卡训练' },
  { id: 'loss', label: '训练 Loss' },
  { id: 'assistant', label: 'AI 助手接入' },
  { id: 'film', label: '上手视频' },
] as const

const COMMANDS = [
  { title: '查看实例内的 GPU', code: 'nvidia-smi' },
  { title: 'PyTorch DDP 四卡训练', code: 'torchrun --nproc_per_node=4 train.py' },
  {
    title: 'Ultralytics YOLO 四卡训练',
    code: 'yolo detect train data=/data/dataset.yaml model=yolo11n.pt device=0,1,2,3 batch=64',
  },
  { title: '后台运行并保留日志', code: 'nohup python3 train.py > /data/train.log 2>&1 &' },
]

const LOSS_SNIPPET = `echo '{"epoch": 1, "train_loss": 0.42, "val_loss": 0.39}' >> /data/loss.jsonl`

function GuideSection({
  id,
  children,
}: {
  id: (typeof SECTIONS)[number]['id']
  children: ReactNode
}) {
  const label = SECTIONS.find((section) => section.id === id)?.label
  return (
    <section
      id={id}
      aria-labelledby={`guide-title-${id}`}
      tabIndex={-1}
      className="scroll-mt-4 rounded-xl border border-line bg-panel p-4 shadow-card sm:scroll-mt-7 sm:p-6"
    >
      <h2 id={`guide-title-${id}`} className="mb-4 text-base font-semibold text-fg sm:text-lg">{label}</h2>
      <div className="space-y-4 text-sm leading-relaxed text-muted">{children}</div>
    </section>
  )
}

function GuideCommand({ title, code }: { title: string; code: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-canvas px-3.5 py-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-fg">{title}</span>
        <CopyButton text={code} label={`复制${title}`} />
      </div>
      <pre tabIndex={0} className="mono overflow-x-auto rounded-md bg-panel px-3 py-2.5 text-xs leading-6 text-fg">
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function GuidePage({ onNavigate }: { onNavigate: (page: PageId) => void }) {
  useEffect(() => {
    const anchor = window.location.hash.slice(1)
    if (SECTIONS.some((section) => section.id === anchor)) {
      document.getElementById(anchor)?.scrollIntoView()
    }
  }, [])

  return (
    <div>
      <PageHeader title="使用文档" />
      <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[12rem_minmax(0,1fr)] xl:gap-8">
        <nav aria-label="文档目录" className="rounded-xl border border-line bg-panel p-3 xl:sticky xl:top-0">
          <h2 className="px-2 pb-2 text-sm font-semibold text-fg">目录</h2>
          <div className="flex flex-wrap gap-1 xl:flex-col">
            {SECTIONS.map((section) => (
              <a
                key={section.id}
                href={`#${section.id}`}
                className="rounded-lg px-2.5 py-2 text-sm text-muted hover:bg-accent-soft hover:text-accent"
              >
                {section.label}
              </a>
            ))}
          </div>
        </nav>

        <div className="min-w-0 space-y-5">
          <GuideSection id="overview">
            <dl className="grid gap-4 sm:grid-cols-2">
              <div className="rounded-lg bg-canvas p-4">
                <dt className="mb-1 font-semibold text-fg">我的概览</dt>
                <dd>查看运行中的个人与共创实例、名下实例配额和 GPU 用量。展开「连接与配置」查看 SSH、镜像和资源限制。GPU 规格在独立列表中查看，临期实例会在页首提醒。</dd>
              </div>
              <div className="rounded-lg bg-canvas p-4">
                <dt className="mb-1 font-semibold text-fg">系统概览</dt>
                <dd>管理员可查看 Docker 状态、主机资源和物理 GPU，展开「趋势与占用」查看曲线、实例和进程。点开告警可以看具体阈值，从「我的实例」切回个人视图。</dd>
              </div>
            </dl>
            <Button onClick={() => onNavigate('dashboard')}>
              打开当前账号的概览 <ArrowRight aria-hidden="true" size={14} />
            </Button>
          </GuideSection>

          <GuideSection id="instances">
            <ol className="list-decimal space-y-2.5 pl-5 marker:font-medium marker:text-fg">
              <li>打开「实例管理」，点击「新建实例」并选择镜像。纯 CPU 任务可以跳过 GPU 规格。</li>
              <li>按任务需要选 GPU 型号和数量，设置租期。规格和单实例上限是申请参考，系统根据实际物理卡匹配，部分规格允许共享同一张卡。并发任务会竞争共享显存。</li>
              <li>实例进入「运行中」后，点击「终端」访问容器。需要外部 SSH 时，在「我的概览」展开「连接与配置」查看地址。启用了桌面的实例还提供「桌面」入口。</li>
              <li>Web SSH 使用实例账号登录。Tab 补全、上下键查历史、Ctrl+C 中断命令。用 Ctrl+Shift+C 复制选中文字。</li>
              <li>重启和调整实例资源会保留容器内的文件与已安装软件。更换基础镜像后，可从「我的镜像」找到旧环境快照。</li>
            </ol>
            <div className="space-y-2 rounded-lg border border-line bg-canvas p-3.5">
              <h3 className="font-semibold text-fg">服务开机自启</h3>
              <p>在实例终端注册启动脚本。让服务在前台运行，实例启动时会用 SSH 登录账号运行它。</p>
              <pre className="mono overflow-x-auto rounded-md bg-raised p-2.5 text-xs">{'cd /data\n706-service enable myapp -- bash /data/start.sh\n706-service start myapp\n706-service logs myapp'}</pre>
              <p><code className="mono">706-service status</code> 查看状态。用 <code className="mono">stop</code> 停止进程，用 <code className="mono">disable</code> 取消自启。</p>
            </div>
            <Button variant="primary" onClick={() => onNavigate('instances')}>
              前往实例管理 <ArrowRight aria-hidden="true" size={14} />
            </Button>
          </GuideSection>

          <GuideSection id="storage-lease">
            <dl className="space-y-3">
              <div>
                <dt className="font-semibold text-fg"><code className="mono">/data</code> 实例数据</dt>
                <dd className="mt-1">把代码、权重、检查点和日志保存在这里。重启和到期保留期内的原地恢复会保留该目录。</dd>
              </div>
              <div>
                <dt className="font-semibold text-fg"><code className="mono">/datasets</code> 公共数据集</dt>
                <dd className="mt-1">实例可直接读取只读挂载的数据集。所有实例共用 <code className="mono">/cache</code> 缓存。</dd>
              </div>
              <div>
                <dt className="font-semibold text-fg">租期与续期</dt>
                <dd className="mt-1">默认租期为 7 天。到期先停机，默认保留 14 天，可在「实例管理」续期恢复。超过保留期后会清理容器和实例数据。</dd>
              </div>
            </dl>
            <p className="rounded-lg border border-warn/30 bg-warn/10 px-3.5 py-3 text-fg">
              <strong>手动销毁会同时清理容器和实例数据。</strong> 销毁前先下载需要保留的文件。
            </p>
          </GuideSection>

          <GuideSection id="multi-gpu">
            <p>先确认实例可见的 GPU 数量，再将训练命令的设备列表或进程数改为实际值。下方训练命令以四卡为例，批量大小要按可用显存调整。</p>
            <p>以 RTX 5070 (12 GB) 规格为例，Linux 实例内的 <code className="mono">nvidia-smi</code> 显示该规格的型号与显存。管理员的「系统概览」显示服务器实际安装的物理卡。</p>
            <div className="grid gap-3 lg:grid-cols-2">
              {COMMANDS.map((item) => <GuideCommand key={item.title} {...item} />)}
            </div>
          </GuideSection>

          <GuideSection id="loss">
            <p>打开「实例管理」中运行实例的 Loss 面板查看训练曲线。日志应写在 <code className="mono">/data</code> 内。</p>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>Ultralytics YOLO 的 <code className="mono">results.csv</code></li>
              <li>HuggingFace Trainer 的 <code className="mono">trainer_state.json</code></li>
              <li>包含 <code className="mono">train_loss</code> 或 <code className="mono">val_loss</code> 的 CSV、JSONL，例如 <code className="mono">/data/loss.jsonl</code></li>
            </ul>
            <GuideCommand title="追加一条训练记录" code={LOSS_SNIPPET} />
          </GuideSection>

          <GuideSection id="assistant">
            <dl className="space-y-3">
              <div>
                <dt className="font-semibold text-fg">提示词接入</dt>
                <dd className="mt-1">在「我的助手」选择「外部 AI 助手接入」，设置有效期，复制提示词到支持联网工具的 AI 客户端。</dd>
              </div>
              <div>
                <dt className="font-semibold text-fg">MCP 接入</dt>
                <dd className="mt-1">选择「MCP」并复制客户端配置。用 <code className="mono">get_instance_services</code> 查询状态和日志，用 <code className="mono">manage_instance_service</code> 管理服务自启。工具列表按账号权限显示。</dd>
              </div>
              <div>
                <dt className="font-semibold text-fg">微信专属助手</dt>
                <dd className="mt-1">打开「微信专属助手」，认领并配置助手后生成二维码，在微信中扫码绑定。</dd>
              </div>
              <div>
                <dt className="font-semibold text-fg">管理员对话测试</dt>
                <dd className="mt-1">在「微信专属助手」添加并保存模型池。对话测试会轮询模型，遇到限额或故障会自动切换，并分别显示流式回答和可展开的思考内容。使用全局配置的微信助手重启后会分配首选模型和备用模型。</dd>
              </div>
            </dl>
            <Button onClick={() => onNavigate('openclaw')}>
              打开我的助手 <ArrowRight aria-hidden="true" size={14} />
            </Button>
          </GuideSection>

          <GuideSection id="film">
            <video
              src="/706-experience-film.mp4"
              aria-label="706 工坊算力平台上手视频"
              controls
              playsInline
              preload="none"
              className="aspect-video w-full overflow-hidden rounded-lg bg-slate-950 object-contain"
            />
          </GuideSection>
        </div>
      </div>
    </div>
  )
}
