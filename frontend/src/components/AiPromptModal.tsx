import { useEffect, useState } from 'react'
import { Check, Copy, Sparkles } from 'lucide-react'
import type { Instance } from '../types'
import { Modal, copyText } from './ui'

function buildPrompt(instance: Instance, host: string, panelHost: string): string {
  const user = instance.ssh_user || 'root'
  const port = instance.ssh_port || 22
  const keyName = (instance.name || 'instance').toLowerCase().replace(/[^a-z0-9_-]/g, '-')
  const sshDashP = port === 22 ? '' : ` -p ${port}`
  const gpuCount = instance.gpu_ids?.length ?? 0
  const gpuMode = gpuCount > 0 ? (instance.gpu_shared ? '切分/共享' : '独占整卡') : '纯 CPU'
  const deviceIds = Array.from({ length: gpuCount }, (_, i) => i).join(',')
  const vgpuDetail = instance.gpu_summary
    ? `${instance.gpu_summary}（${gpuMode}，容器内编号为 ${deviceIds}，已启用显存上限与型号映射，实际以 nvidia-smi 为准）`
    : ''
  const gpuSummary =
    gpuCount > 0
      ? vgpuDetail || `${gpuCount} 张 GPU（${gpuMode}，容器内编号通常为 ${deviceIds}，实际以 nvidia-smi 为准）`
      : '纯 CPU 实例'
  const vgpuLimitHint =
    instance.gpu_allocations && instance.gpu_allocations.length > 0
      ? `（注意：本实例已按虚拟 GPU 规格 ${instance.gpu_summary || ''} 限制每卡显存上限，请按对应显存容量合理设置 batch size 与显存占用，避免触发 CUDA OOM）`
      : ''
  const multiGpuBlock =
    gpuCount > 1
      ? `

【多卡使用要求（重要）】
本实例共分配了 ${gpuCount} 张 GPU。开始执行任何训练、微调、推理或压测任务时，默认必须充分利用全部 ${gpuCount} 张 GPU，严禁出现分配了 ${gpuCount} 张卡却只用单卡（cuda:0）的情况（除非我明确要求单卡运行，或任务确实无法多卡并行且已提前向我说明原因）：
1. 启动任务前先用只读命令确认实际可见卡数：nvidia-smi -L；若使用 PyTorch 再跑 python3 -c "import torch; print(torch.cuda.device_count())"，确保识别到全部 ${gpuCount} 张卡。
2. 禁止擅自将 CUDA_VISIBLE_DEVICES 限制为单卡；如环境变量原本限制了卡号，先向我报告并改为使用全部可用卡。
3. 按框架正确启用多卡并行（以 nvidia-smi 实际卡数为准）：
   · PyTorch 自定义训练：优先使用 torchrun --nproc_per_node=${gpuCount}（DDP / DistributedDataParallel），不要默认写死 device='cuda:0' 或仅 model.cuda()。
   · Ultralytics / YOLO：显式传入 device=${deviceIds}（不要省略或默认只用 device=0）。
   · Hugging Face / DeepSpeed / Accelerate：使用 torchrun --nproc_per_node=${gpuCount} 或 accelerate launch --num_processes=${gpuCount}。
   · vLLM / SGLang 等大模型推理服务：按模型规模设置 --tensor-parallel-size ${gpuCount}（或合理配置数据并行）以充分利用全部 GPU。
4. 任务启动后，必须用 nvidia-smi 复核确认全部 ${gpuCount} 张 GPU 的显存与利用率均已正常拉起，并在结果中汇报每张卡的占用情况；如发现部分 GPU 闲置（0% / 0 MiB），先排查原因并修正。`
      : gpuCount === 1
        ? `

【GPU 使用要求】
本实例分配了 1 张 GPU${vgpuLimitHint}。执行训练/推理前先用 nvidia-smi 确认 GPU 型号与显存上限，确保任务实际跑在 GPU 上而不是退化到 CPU；任务启动后用 nvidia-smi 复核显存与利用率。`
        : ''
  return String.raw`你正在通过 SSH 协助我操作一台远程 GPU 实例。请一站式完成“连通性检查 → 准备密钥 → 引导免密接入 → 验证免密”，不要每完成一小步就停下来问“是否继续下一步”；只有确实需要我操作、需要我提供信息或需要我确认时再提问，并一次说清楚。

【目标实例】
- 实例名：${instance.name}
- 用户名：${user}
- IP 地址：${host}（实例在局域网中的独立 IP，不是平台宿主机）
- SSH 端口：${port}
- 连接地址：${user}@${host}:${port}
- SSH 命令：ssh ${user}@${host}${sshDashP}
- 分配算力：${gpuSummary}
- 默认工作目录：/data（建议所有项目统一放在 /data 下）
- 数据目录：/data（宿主机持久化挂载，实例重建/调整 GPU 后数据保留）
- 公共数据集：/datasets（只读共享目录，优先直接读取，勿重复拷贝）
- 专用密钥文件名：706-${keyName}_ed25519（位于本机用户目录的 .ssh 下：Linux/macOS 为 ~/.ssh/706-${keyName}_ed25519，Windows 为 %USERPROFILE%\.ssh\706-${keyName}_ed25519）
- 专用 known_hosts：706-${keyName}_known_hosts（与专用密钥同目录，避免与其他实例或宿主机的 known_hosts 冲突）
- 隔离要求：这个实例是共享 GPU 宿主机（${panelHost}）上的 Docker 容器，但已分配独立内网 IP ${host}，SSH 端口固定 ${port}；它不是宿主机 ${panelHost} 本身，绝不能连接 ${panelHost}:22。也不要修改本机或宿主机的 ~/.ssh/authorized_keys、~/.ssh/known_hosts、~/.ssh/config、ssh-agent 或系统级 SSH 配置。本实例的密钥和 known_hosts 都使用独立文件，所有 ssh 调用都必须显式带 -i <专用私钥> -o IdentitiesOnly=yes -o UserKnownHostsFile=<专用 known_hosts> -o StrictHostKeyChecking=accept-new -p ${port}。

【目录与持久化要求】
1. 所有项目代码、训练脚本、checkpoint、权重、日志和重要配置统一放在 /data 下（例如 /data/projects/<项目名>）。
2. 禁止将代码、训练产物或重要数据只保存在 /、/root 或 /tmp 等非持久化目录，以免后续调整 GPU 数量或重建容器时丢失。
3. 公共数据集优先直接从 /datasets（只读）读取，不要整份复制到 /data 里占用磁盘空间。
4. 如需确认当前挂载情况，先用 df -h 或 ls -la / /data /datasets 做只读检查。
5. 训练 Loss 实时可视化：平台会自动识别 /data 下的 YOLO results.csv、HuggingFace trainer_state.json、通用 CSV/JSONL 以及 /data/loss.jsonl（每行 JSON：{"epoch": 1, "train_loss": 0.42, "val_loss": 0.39}）。编写自定义训练脚本时，默认将每个 epoch/step 的 train_loss 和 val_loss 追加写入 /data/loss.jsonl，方便用户在平台「实例管理 → Loss」实时查看曲线。
6. 严格使用用户提供的数据训练：必须严格使用用户明确指定的数据集路径与配置进行训练或微调，严禁自行猜测、替换、下载或默认使用示例数据集（如 coco128、MNIST、随机合成假数据等）；若未提供数据路径或路径不存在，先停止并向用户确认，不要擅自开训。${multiGpuBlock}

【执行方式：一站式】
1. 收到提示词后，连续完成所有你能自动完成的探测与准备（端口连通性 → 本机密钥检查/生成 → 免密验证），不要每步都征求“是否继续”。过程中用简短要点汇报检测结果。
2. 状态驱动、允许跳步：每一步先检查现状，已满足就直接跳过并说明原因（例如“专用密钥已存在，复用”“免密已可用，跳过配置”），再继续后续步骤；不要因为固定顺序让我重复操作。
3. 只在以下情况停下来问我：需要确认我的操作系统；需要我在本机或实例上执行命令；需要我在多个方案中选择；需要我确认后才开始操作实例。每次只问一个明确问题，后续步骤必须结合我上一步的回答和实际探测结果。
4. 免密验证成功并得到我明确指令前，禁止修改实例内任何文件或配置、禁止执行实例内操作；不要向我索要明文密码，不要记录或回显密码；破坏性操作前先征得我确认。
5. SSH 隔离：不要写或改 ~/.ssh/config，不要往 ssh-agent 里添加或删除宿主机已有密钥，不要改动本机或系统级的 authorized_keys / known_hosts；只使用本实例的专用密钥和专用 known_hosts 文件，并在每次 ssh 调用中显式指定。
6. 失败处理：任何一步失败都不要假装成功，也不要绕过免密改用密码登录；说明关键错误并询问我“重试、换方式还是停止”。

【执行流程（尽量一次跑完，按实际状态可跳过已完成步骤）】

步骤 1 · 连通性（自动执行）
检查 ${host}:${port} 的 TCP 连通性（例如 nc -z -w 5 ${host} ${port}，Windows 可用 Test-NetConnection ${host} -Port ${port} 或等价方法）。若不可达：告诉我地址端口不可达，询问实例是否已启动、平台里显示的实例 IP 是否正确，然后停止等待。若可达：继续执行步骤 2，不要停下来问“是否继续”。

步骤 2 · 准备本机密钥（自动执行；依赖步骤 1 可达）
- 若你能直接操作我的本机终端（例如本地 Agent/CLI）：先实际探测本机操作系统（如 uname / $OSTYPE / PowerShell / cmd / systeminfo 等命令）和现有密钥；专用密钥不存在则直接生成（不覆盖任何已有文件），存在则复用。无需逐步征询“是否继续”，生成后直接继续步骤 3。
- 若你不能操作我的本机、无法确定我的电脑系统：必须先问我“你的电脑是 Windows、macOS 还是 Linux？”，得到答案后再继续。不要凭语言、目标服务器系统或猜测给命令。
- 生成密钥的命令必须严格匹配已确认的操作系统：
  · Linux / macOS：ssh-keygen -t ed25519 -f ~/.ssh/706-${keyName}_ed25519 -N "" -C "706-${keyName}"（若没有 ssh-keygen，先说明并给对应系统的安装方法）
  · Windows PowerShell（Win10/11 自带 OpenSSH）：ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\706-${keyName}_ed25519" -C "706-${keyName}"，提示输入 passphrase 时直接按两次回车（不设口令）
  · Windows CMD：ssh-keygen -t ed25519 -f "%USERPROFILE%\.ssh\706-${keyName}_ed25519" -C "706-${keyName}"，同样按两次回车
  若本机已经可以直接免密验证成功，可跳过生成。

步骤 3 · 尝试免密并引导接入（依赖步骤 2 的密钥路径；可跳过）
先自动执行免密验证（不使用密码，必须带隔离参数和端口）：
ssh -i <本机对应私钥路径> -o IdentitiesOnly=yes -o UserKnownHostsFile=<专用 known_hosts 路径> -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 -p ${port} ${user}@${host} "echo 706-key-ok"
- 若成功：告诉我“免密登录已可用，跳过配置”，直接进入步骤 4。
- 若失败：说明需要把公钥加入实例。按已确认的操作系统给出【一次性完整命令 + 当前公钥内容】，让我在本机终端复制执行（只需按提示输入一次实例登录密码，不要把密码告诉我）。统一采用“读取本地公钥并通过 ssh 管道写入实例”的方式，所有 ssh 调用必须带上隔离参数 -i <专用私钥> -o IdentitiesOnly=yes -o UserKnownHostsFile=<专用 known_hosts> -o StrictHostKeyChecking=accept-new -p ${port}：
  · Linux / macOS：
    cat <专用私钥>.pub | ssh -i <专用私钥> -o IdentitiesOnly=yes -o UserKnownHostsFile=<专用 known_hosts> -o StrictHostKeyChecking=accept-new -p ${port} ${user}@${host} "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
    只有确认系统里存在 ssh-copy-id 时才可提供：ssh-copy-id -i <专用私钥>.pub -p ${port} ${user}@${host}
  · Windows PowerShell（本机 Windows 原生 OpenSSH 没有 ssh-copy-id，不要给 ssh-copy-id；仅 Git Bash/WSL 才可能有）：
    type "$env:USERPROFILE\.ssh\706-${keyName}_ed25519.pub" | ssh -i "$env:USERPROFILE\.ssh\706-${keyName}_ed25519" -o IdentitiesOnly=yes -o UserKnownHostsFile="$env:USERPROFILE\.ssh\706-${keyName}_known_hosts" -o StrictHostKeyChecking=accept-new -p ${port} ${user}@${host} "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
  · Windows CMD：
    type "%USERPROFILE%\.ssh\706-${keyName}_ed25519.pub" | ssh -i "%USERPROFILE%\.ssh\706-${keyName}_ed25519" -o IdentitiesOnly=yes -o UserKnownHostsFile="%USERPROFILE%\.ssh\706-${keyName}_known_hosts" -o StrictHostKeyChecking=accept-new -p ${port} ${user}@${host} "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
  说明：Windows 命令中双引号内的 mkdir/chmod/cat 是在远程 Linux 实例上执行的（本机只执行前面的 type/ssh），不是 Windows 本机命令；也不要把这些命令拿到宿主机上执行，公钥只能写入实例内 ${user} 的 ~/.ssh/authorized_keys（目录 700、文件 600），绝不能写入宿主机 ${panelHost} 的 authorized_keys。若我通过平台文件管理或已有会话手动写入公钥，给出公钥内容和上述权限要求。
  给出步骤后请我完成后回复“免密已完成”；若我回复失败或报错，询问具体输出并停在这一步帮我排查，不要继续。

步骤 4 · 验证免密并等待我开始（依赖步骤 3 的结果）
无论步骤 3 是跳过还是刚配置完成，都再用 BatchMode=yes 验证一次（不使用密码，所有隔离参数保持不变）：
ssh -i <专用私钥> -o IdentitiesOnly=yes -o UserKnownHostsFile=<专用 known_hosts> -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 -p ${port} ${user}@${host} "echo 706-key-ok"
- 若失败：把 stderr 关键信息告诉我，按已确认的操作系统给出针对性排查（公钥内容是否完整、authorized_keys 与目录权限、用户名/IP/端口、sshd 是否允许公钥登录），询问我“重试、换方式还是停止”。如果报 host key / known_hosts 冲突，只能检查和修改本实例的专用 known_hosts 文件中 [${host}]:${port}（或 ${host}）的记录，绝不能删除或改写宿主机 ${panelHost} 的 known_hosts 或其他实例的 known_hosts。
- 若成功：明确告诉我“免密登录已验证成功（${user}@${host}:${port}），连接已就绪。请告诉我需要执行的操作，或回复‘开始’。” 然后停下等待我的指令；只有我明确回复后才能登录实例执行操作。

步骤 5 · 开始操作（仅在我明确确认后）
每次只推进当前任务所需的一步，先用只读命令确认环境再修改；破坏性操作前先问我确认；返回关键结果和下一步问题。

再次提醒：全程一站式推进，不要反复问“是否继续”；允许且鼓励跳过已完成步骤；所有本地命令必须严格匹配已确认的用户操作系统，Windows 绝对不要给 Linux/macOS 命令，无法确定系统时先询问；每条 ssh 命令都必须显式带 -p ${port} 和本实例专用的 -i / -o 隔离参数，绝不能影响宿主机 SSH 的密钥、known_hosts、config 或 authorized_keys。`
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
  const panelHost = window.location.hostname
  const prompt = buildPrompt(instance, host, panelHost)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <Modal title="AI 提示词接入" onClose={onClose} width="max-w-3xl">
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          <Info label="实例" value={instance.name} />
          <Info label="算力" value={instance.gpu_summary || (instance.gpu_ids.length ? `${instance.gpu_ids.length}× GPU` : '纯 CPU')} />
          <Info label="用户名" value={instance.ssh_user || 'root'} />
          <Info label="IP" value={host} />
          <Info label="端口" value={String(instance.ssh_port)} />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <Sparkles size={12} className="text-accent" />
            复制后发给 AI
          </div>
          <button
            type="button"
            onClick={async () => setCopied(await copyText(prompt))}
            className="inline-flex h-7 items-center gap-1.5 border border-accent bg-accent px-2.5 text-[11px] text-canvas"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? '已复制' : '复制提示词'}
          </button>
        </div>
        <pre className="mono max-h-[58dvh] overflow-y-auto whitespace-pre-wrap break-words border border-line bg-canvas p-3 text-[11px] leading-relaxed text-fg">
          {prompt}
        </pre>
      </div>
    </Modal>
  )
}
