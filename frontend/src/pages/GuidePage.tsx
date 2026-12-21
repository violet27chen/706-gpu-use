import { ArrowRight, BookOpen, Cpu, HardDrive, LineChart, PlayCircle, Sparkles } from 'lucide-react'
import { Button, CopyButton, PageHeader } from '../components/ui'
import type { PageId } from '../components/Sidebar'

const SECTIONS = [
  { id: 'film', label: '体验片' },
  { id: 'assistant', label: '外部 AI 接入' },
  { id: 'multi-gpu', label: '多卡训练' },
  { id: 'storage-lease', label: '数据与租期' },
  { id: 'loss', label: '训练 Loss' },
]

const COMMANDS = [
  {
    title: 'Ultralytics YOLO 四卡训练',
    code: 'yolo detect train data=/data/dataset.yaml model=yolo11n.pt device=0,1,2,3 batch=64',
  },
  {
    title: 'PyTorch DDP 四卡训练',
    code: 'torchrun --nproc_per_node=4 train.py',
  },
  {
    title: '后台持久运行防终端断开',
    code: 'nohup python3 train.py > /data/train.log 2>&1 &',
  },
  {
    title: '复核四卡显存与利用率',
    code: 'nvidia-smi',
  },
]

const LOSS_SNIPPET = `echo '{"epoch": 1, "train_loss": 0.42, "val_loss": 0.39}' >> /data/loss.jsonl`

export function GuidePage({ onNavigate }: { onNavigate: (page: PageId) => void }) {
  function scrollToSection(id: string) {
    const el = document.getElementById(id)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      window.history.replaceState(null, '', `/guide#${id}`)
    }
  }

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="使用文档"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="hidden items-center gap-1 rounded-lg border border-line bg-panel p-1 sm:inline-flex">
              {SECTIONS.map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => scrollToSection(sec.id)}
                  className="rounded-md px-2.5 py-1 text-[12px] text-muted hover:bg-raised hover:text-fg"
                >
                  {sec.label}
                </button>
              ))}
            </div>
            <Button variant="primary" onClick={() => onNavigate('openclaw')}>
              <Sparkles size={14} />
              前往外部 AI 接入
            </Button>
          </div>
        }
      />

      {/* 1. 使用体验片 */}
      <section id="film" className="scroll-mt-6 rounded-xl border border-line bg-panel p-5 shadow-card">
        <div className="mb-3.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <PlayCircle size={17} />
            </div>
            <div>
              <h2 className="text-[14.5px] font-semibold text-fg">49 秒快速上手体验片</h2>
              <p className="text-[12px] text-muted">复制外接提示词 → Codex CLI 自动巡检并开训 → 四卡满载与实时 Loss</p>
            </div>
          </div>
          <span className="mono hidden rounded-md bg-raised px-2 py-1 text-[11px] text-faint sm:inline">
            1080p · 00:49
          </span>
        </div>
        <div className="overflow-hidden rounded-xl border border-line bg-canvas">
          <video
            src="/706-experience-film.mp4"
            controls
            playsInline
            preload="metadata"
            className="aspect-video w-full bg-canvas object-contain"
          />
        </div>
      </section>

      {/* 2. 外部 AI 助手一键接入 */}
      <section id="assistant" className="scroll-mt-6 rounded-xl border border-line bg-panel p-5 shadow-card">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <Sparkles size={17} />
            </div>
            <h2 className="text-[14.5px] font-semibold text-fg">外部 AI 助手一键接入</h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('openclaw')}
            className="inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline"
          >
            打开我的助手
            <ArrowRight size={13} />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="mono text-[11px] font-semibold text-accent">STEP 01</div>
            <div className="mt-1.5 text-[13.5px] font-semibold text-fg">复制专属提示词</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
              进入「我的助手 → 外部 AI 助手接入」，选择令牌有效期后点击「一键复制提示词」。
            </p>
          </div>
          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="mono text-[11px] font-semibold text-accent">STEP 02</div>
            <div className="mt-1.5 text-[13.5px] font-semibold text-fg">粘贴给项目 AI</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
              在 Codex CLI、Claude Code 或 Cursor 中直接粘贴并说明训练需求，无需手动配置 SSH。
            </p>
          </div>
          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="mono text-[11px] font-semibold text-accent">STEP 03</div>
            <div className="mt-1.5 text-[13.5px] font-semibold text-fg">自动巡检并开训</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
              AI 会先检查 GPU 显存与宿主机 CPU/内存余量防止 OOM，再创建实例并执行容器内命令。
            </p>
          </div>
        </div>
      </section>

      {/* 3. 多卡并行训练 */}
      <section id="multi-gpu" className="scroll-mt-6 rounded-xl border border-line bg-panel p-5 shadow-card">
        <div className="mb-4 flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
            <Cpu size={17} />
          </div>
          <div>
            <h2 className="text-[14.5px] font-semibold text-fg">多卡并行训练常用命令</h2>
            <p className="text-[12px] text-muted">分配多张 GPU 后需在训练命令中显式指定全部卡号或使用 torchrun，否则默认只用 GPU 0。</p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {COMMANDS.map((item) => (
            <div key={item.title} className="rounded-xl border border-line bg-canvas p-3.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-fg">{item.title}</span>
                <CopyButton text={item.code} />
              </div>
              <pre className="mono overflow-x-auto rounded-lg border border-line bg-panel px-3 py-2 text-[11.5px] text-fg">
                {item.code}
              </pre>
            </div>
          ))}
        </div>
      </section>

      {/* 4. 数据持久化与租期 */}
      <section id="storage-lease" className="scroll-mt-6 rounded-xl border border-line bg-panel p-5 shadow-card">
        <div className="mb-4 flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
            <HardDrive size={17} />
          </div>
          <h2 className="text-[14.5px] font-semibold text-fg">数据目录与实例租期规则</h2>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="mono text-[12px] font-semibold text-fg">/data 持久化目录</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
              代码、模型权重、checkpoint 与训练日志请统一保存在 <span className="mono text-fg">/data</span>，实例重启或原地复原均保留。
            </p>
          </div>
          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="mono text-[12px] font-semibold text-fg">/datasets 公共数据集</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
              宿主机只读挂载目录，训练脚本直接读取路径即可，不要整份复制到 <span className="mono text-fg">/data</span> 占用空间。
            </p>
          </div>
          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="text-[12.5px] font-semibold text-fg">租期与 14 天到期保留</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
              默认 7 天，最长可设 10 年并随时续期。到期停机后保留 14 天，期间续期或启动可原地复原；超期将自动销毁容器及 <span className="mono text-fg">/data</span>。
            </p>
          </div>
        </div>
      </section>

      {/* 5. 训练 Loss 实时曲线 */}
      <section id="loss" className="scroll-mt-6 rounded-xl border border-line bg-panel p-5 shadow-card">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <LineChart size={17} />
            </div>
            <div>
              <h2 className="text-[14.5px] font-semibold text-fg">训练 Loss 实时折线图</h2>
              <p className="text-[12px] text-muted">在「实例管理」点击实例的 Loss 按钮即可每 3 秒自动刷新 Train 与 Val 曲线。</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('instances')}
            className="inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline"
          >
            前往实例管理
            <ArrowRight size={13} />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="text-[12.5px] font-semibold text-fg">自动识别的日志格式</div>
            <ul className="mt-2 space-y-1.5 text-[12px] text-muted">
              <li>• Ultralytics YOLO：<span className="mono text-fg">/data/**/results.csv</span></li>
              <li>• HuggingFace Trainer：<span className="mono text-fg">/data/**/trainer_state.json</span></li>
              <li>• 通用训练日志：含 <span className="mono text-fg">train_loss / val_loss</span> 列的 CSV 或 JSONL</li>
              <li>• 平台约定文件：<span className="mono text-fg">/data/.706_loss.jsonl</span> 或 <span className="mono text-fg">/data/loss.jsonl</span></li>
            </ul>
          </div>

          <div className="rounded-xl border border-line bg-canvas p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold text-fg">自定义脚本一行上报示例</span>
              <CopyButton text={LOSS_SNIPPET} />
            </div>
            <pre className="mono overflow-x-auto rounded-lg border border-line bg-panel px-3 py-2.5 text-[11.5px] text-fg">
              {LOSS_SNIPPET}
            </pre>
            <div className="mt-2 flex items-center gap-1.5 text-[11.5px] text-faint">
              <BookOpen size={12} />
              <span>支持总 Loss 与子项切换、EMA 平滑以及对数坐标。</span>
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
