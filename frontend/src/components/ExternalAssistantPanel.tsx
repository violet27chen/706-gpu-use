import { useEffect, useMemo, useState } from 'react'
import { Check, Copy, KeyRound, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react'
import { api } from '../api'
import type { User } from '../types'
import { Button, ErrorLine, copyText } from './ui'

const SUPPORTED_CLIENTS = ['Codex', 'Claude Code', 'WorkBuddy', '豆包', 'Cursor / OpenCode']
const EXPIRY_OPTIONS = [
  { days: 7, label: '7 天' },
  { days: 30, label: '30 天' },
  { days: 90, label: '90 天' },
  { days: 180, label: '180 天' },
  { days: 0, label: '永不过期' },
]

function buildExternalAssistantPrompt(params: {
  baseUrl: string
  token: string
  username: string
  role: 'admin' | 'user'
  expiresDays: number
  includeSshGuide: boolean
}): string {
  const { baseUrl, token, username, role, expiresDays, includeSshGuide } = params
  const isAdmin = role === 'admin'
  const roleLabel = isAdmin ? '管理员' : '普通成员'

  const roleOpening = isAdmin
    ? '你现在已以 **平台管理员** 身份接入 **706 工坊算力平台**，请作为我的专属算力运维与平台管理助手，协助我管理全平台 GPU 算力、全体成员实例、账号配额与全局策略。'
    : '你现在已接入 **706 工坊算力平台**，请作为我的专属算力平台助手，按我当前的普通成员权限协助我查询平台算力并管理我名下的实例与数据。'

  const adminBlock = isAdmin
    ? `
### 6. 管理员专属权限与运维接口（当前账号为管理员，可用）
- **跨账号实例运维**：可查看、启停、重启、续期、编辑、执行命令、销毁全平台任意成员的实例，且不受个人实例数与 GPU 配额限制（仍须遵守宿主机物理资源防过载规范）。
- **无停机免配额转移实例**：\`POST /api/instances/{id}/transfer\`（Body：\`{"target_user_id":2}\`）。误用管理员账号替成员建错实例时，直接调用此接口划转，容器不重启、任务不中断。
- 成员列表与配额占用：\`GET /api/users\`
- 创建成员：\`POST /api/users\`（Body：\`{"username","display_name","password","role":"user","max_instances":0,"max_gpus":4}\`）
- 修改成员/配额/启用停用：\`PATCH /api/users/{id}\`
- 重置成员密码：\`POST /api/users/{id}/reset-password\`
- 删除成员：\`DELETE /api/users/{id}?force=false\`（**执行前必须二次确认**）
- 平台全局策略（自助注册、默认配额、GPU 空闲自动停机、工坊密码）：\`GET /api/users/settings\`、\`PATCH /api/users/settings\`
- 平台操作审计日志：\`GET /api/logs\`
- 全部成员的助手实例：\`GET /api/openclaw/admin/instances\``
    : `
### 权限边界（当前账号为普通成员）
- 可管理**自己名下**的算力实例、镜像、文件存储与个人资料，也可将自己名下实例转移给其他活跃成员（受目标成员配额限制）；查看平台 GPU 和他人实例为只读。
- 无管理员权限，若调用管理接口返回 \`403\`，请直接如实说明权限不足，不要尝试绕过。`

  const firstCheckRule = isAdmin
    ? '1. **先验证连通性（管理员总览）**：收到本提示词后，请立即调用 `GET /api/auth/me`、`GET /api/gpus`、`GET /api/system/metrics` 和 `GET /api/instances`，简明汇报当前 GPU 空闲情况、宿主机负载、全平台运行中/到期保留中实例及成员占用分布，然后等待我的下一步指令。'
    : '1. **先验证连通性**：收到本提示词后，请立即调用 `GET /api/auth/me`、`GET /api/gpus` 和 `GET /api/system/metrics` 验证连通性，简明汇报当前账号配额、GPU 空闲情况与系统负载，然后等待我的下一步指令。'

  const crossAccountRule = isAdmin
    ? '\n7. **跨账号操作必先核对归属人**：作为管理员，你可以操作他人名下的实例；但在对非自己名下的实例执行停止、重启、编辑、执行命令、转移或销毁前，必须先明确报出「实例名、当前归属人、状态与 GPU 占用」并征得我确认，避免误中断他人正在运行的训练任务。'
    : ''

  const sshBlock = includeSshGuide
    ? `

## 进阶：通过 SSH 进入算力实例时的规范
当你需要 SSH 登录由平台创建的 GPU 实例执行训练或调试任务时，必须遵守：
1. 先调用 \`GET /api/instances\` 获取目标实例的独立内网 \`ip_address\`（或 \`ssh_host\`）、\`ssh_port\` 和 \`ssh_user\`；绝不要连接平台宿主机本身。
2. 使用实例专用 SSH 密钥与独立 \`known_hosts\` 文件（显式传 \`-i <专用私钥> -o IdentitiesOnly=yes -o UserKnownHostsFile=<专用 known_hosts> -o StrictHostKeyChecking=accept-new\`），不要改动本机或宿主机的 \`~/.ssh/config\` 与全局 \`known_hosts\`。
3. 所有代码、权重、checkpoint、日志统一保存在持久化目录 \`/data\` 下；公共数据集直接从只读目录 \`/datasets\` 读取，不要整份复制。
4. 若实例分配了多张 GPU，训练/推理默认充分利用全部已分配 GPU（如 \`torchrun --nproc_per_node=N\` 或显式 \`device=0,1,...\`），启动后用 \`nvidia-smi\` 复核各卡显存与利用率。`
    : ''

  return `${roleOpening}

## 平台接入信息
- 平台地址：\`${baseUrl}\`
- 使用文档：\`${baseUrl}/guide\`
- 绑定账号：\`${username}\`（角色：${roleLabel}）
- 令牌有效期：${expiresDays === 0 ? '永不过期' : `${expiresDays} 天`}
- 认证方式：HTTP 请求头携带 \`Authorization: Bearer ${token}\`

## 调用方式
所有平台操作均通过 REST API 完成（优先使用本机终端的 \`curl\`、Python \`requests\` / \`urllib\` 或内置 HTTP 工具），示例：
\`\`\`sh
curl -sS -H "Authorization: Bearer ${token}" "${baseUrl}/api/gpus"
\`\`\`
POST / PATCH 请求请附加 \`-H "Content-Type: application/json"\` 并传入 JSON Body。

## 平台能力清单

### 1. GPU 与系统监控（任务前必查）
- 查看 GPU 状态、每卡剩余可分配显存（\`free_gb\`/\`slices\`）、可选虚拟 GPU 规格（\`vgpu_profiles\`）、温度与占用人：\`GET /api/gpus\`
- 查看宿主机 CPU 负载 / 可用内存 / 磁盘余量与系统预警：\`GET /api/system/metrics\`
- 查看宿主机可用外设（摄像头 / 串口 / CAN）：\`GET /api/gpus/devices\`

### 2. 算力实例管理、虚拟 GPU 切分、租期续期与容器内执行命令
- 列出实例（含 \`can_manage\`、\`gpu_summary\`/\`gpu_allocations\`、独立 IP、SSH 信息、状态 \`running/stopped/expired/initializing/error\` 及 \`expires_at\` / \`retain_until\` / \`expires_in_seconds\` / \`retain_in_seconds\`）：\`GET /api/instances\`
- 创建实例：\`POST /api/instances\`
  - **推荐：按虚拟 GPU 型号与数量申请（支持单卡显存切分）**：
    Body 示例：\`{"name":"train-1","image":"...","gpu_requests":[{"profile_id":"rtx3060-12g","count":1}],"duration_days":7,"cpu_limit":0,"memory_limit_gb":0,"shm_size_gb":0,"ssh_user":"root","ssh_password":"...","desktop_enabled":false,"note":""}\`
    - 可用 \`profile_id\` 及剩余可分配张数从 \`GET /api/gpus\` 的 \`vgpu_profiles\` 读取（例如 4×24GB 宿主机提供 \`rtx3050-6g\`、\`rtx4060-8g\`、\`rtx3060-12g\`、\`rtx4060ti-16g\`、\`rtx4090d-24g\`），支持混选，后端自动装箱并严格校验不超过宿主机容量；单张物理卡可切分给多个实例，容器内 \`nvidia-smi\` 与 PyTorch 会按所选型号与显存上限生效。
    - 如需手动指定物理卡号，仍可传 \`gpu_ids: [0]\` 与 \`gpu_shared: true\`。
  - **使用时长**：\`duration_days\` 默认 \`7\` 天，支持手动设置 \`1 ~ 3650\` 天（最长 10 年）；实例到期后自动停机进入 \`expired\` 状态，容器内环境与 \`/data\` 目录保留 **14 天**，超过 14 天未复原将自动销毁容器并**连同 \`/data\` 目录一并删除**。
  - **Web 桌面**：Ubuntu 22.04 / 24.04、CentOS 7、Rocky Linux 9（CentOS 9 兼容）支持开启 \`desktop_enabled: true\`（自动切换预装 GNOME Web 桌面镜像）。
- **续期与到期原地复原（无需重建实例）**：\`POST /api/instances/{id}/renew\`
  - Body：\`{"days":7,"start_after":true}\`（\`days\` 为 \`1 ~ 3650\`，续期后总剩余时长不超过 10 年 / 3650 天）。
  - 运行中、已停止或到期保留期（\`expired\`）内的实例均可续期；对 \`expired\` 实例传 \`"start_after":true\`（或直接调用 \`POST /api/instances/{id}/start\`）即可**原地复原容器环境与 \`/data\` 并启动**，不要重复新建实例。
- **在实例内直接执行命令（首选，无需 SSH / paramiko / 密码）**：\`POST /api/instances/{id}/exec\`
  - Body：\`{"command":"nvidia-smi && python3 -c 'import torch; print(torch.cuda.is_available())'","workdir":"/data","timeout":60}\`（\`workdir\` 默认 \`/data\`，\`timeout\` 1~600 秒，长耗时训练请用 \`nohup ... > /data/train.log 2>&1 &\` 后台启动）
  - 返回：\`{"exit_code":0,"stdout":"...","stderr":"...","timed_out":false,"truncated":false}\`
  - **凡是需要在实例内检查 CUDA、装包、读写代码、启动/查看训练日志，一律直接调用此接口，不要让用户手动 SSH 或在本机安装 paramiko。**
  - **多卡并行规范**：若实例分配了多张 GPU，训练/推理默认充分利用全部已分配 GPU（如 \`torchrun --nproc_per_node=N\` 或 YOLO \`device=0,1,...\`），严禁分了多卡却只跑单卡，启动后用 \`nvidia-smi\` 复核各卡显存与利用率。
- **训练 Loss 实时曲线（按实例自动追踪 Train / Val）**：
  - 查看实例 Loss 曲线：\`GET /api/instances/{id}/loss\`（可选 \`?source=...\`，自动识别 \`/data\` 下 YOLO \`results.csv\`、HuggingFace \`trainer_state.json\`、通用 CSV/JSONL、\`/data/.706_loss.jsonl\` 与 \`/data/loss.jsonl\`）
  - 上报单条 Loss 点：\`POST /api/instances/{id}/loss\`（Body：\`{"epoch":1,"step":100,"train_loss":0.42,"val_loss":0.39,"reset":false}\`）；清空 API 上报记录：\`DELETE /api/instances/{id}/loss\`
  - **自定义训练脚本规范**：编写自定义训练脚本时，默认在每个 epoch/step 将 \`{"epoch":...,"train_loss":...,"val_loss":...}\` 追加写入 \`/data/loss.jsonl\`（或调用 \`POST /api/instances/{id}/loss\`），以便用户在平台「实例管理 → Loss」实时查看收敛曲线。
- 修改实例配置：\`PATCH /api/instances/{id}\`
- **转移实例归属（容器不中断）**：\`POST /api/instances/{id}/transfer\`（Body：\`{"target_user_id":2}\`，成员列表可查 \`GET /api/users/choices\`）
- **实例共创（多人共同拥有与协作）**：
  - 添加共创成员（创建者/管理员）：\`POST /api/instances/{id}/collaborators\`（Body：\`{"user_id":2}\`）
  - 申请加入他人实例合作：\`POST /api/instances/{id}/collaborators/request\`（Body：\`{"note":"一起调试训练"}\`）
  - 同意合作申请（创建者/管理员）：\`POST /api/instances/{id}/collaborators/{user_id}/approve\`
  - 移除共创成员 / 拒绝申请 / 取消申请或退出共创：\`DELETE /api/instances/{id}/collaborators/{user_id}\`
- 启动 / 停止 / 重启实例：\`POST /api/instances/{id}/start\`、\`/stop\`、\`/restart\`
- 销毁实例：\`DELETE /api/instances/{id}\`（**高风险操作，执行前务必先确认**）

### 3. 镜像管理
- 查看镜像库（包含基础系统/桌面、YOLO、深度学习框架、大模型、机器人、CUDA/Python 等预设及自定义镜像，\`size_bytes\` 为本地真实解压大小）：\`GET /api/images?scope=all\`（可选 \`public\` / \`private\` / \`mine\`）
- 新增镜像 / 拉取镜像：\`POST /api/images\`、\`POST /api/images/{id}/pull\`
- 将实例打包为镜像：\`POST /api/images/commit/{instance_id}\`
- 删除镜像：\`DELETE /api/images/{id}?remove_local=false\`（**执行前先确认**）

### 4. 文件存储管理
- 查看 SFTP 连接信息：\`GET /api/storage/info\`
- 浏览目录：\`GET /api/storage/list?path=\`
- 新建文件夹：\`POST /api/storage/mkdir\`（\`{"path":"..."}\`）
- 重命名 / 复制 / 移动：\`POST /api/storage/rename\`、\`/copy\`、\`/move\`
- 删除文件或目录：\`POST /api/storage/delete\`（\`{"paths":[...]}\`，**执行前先确认**）
- 解压压缩包：\`POST /api/storage/extract?path=...\`

### 5. 个人账户
- 查看当前账号与配额：\`GET /api/auth/me\`
- 修改个人资料：\`PATCH /api/auth/me\`${adminBlock}${sshBlock}

## 任务前资源检查与防过载规范（必须遵守）
每次**创建实例、启动/复原实例，或在实例内启动训练、推理、编译、数据预处理、大文件下载等重负载任务之前**，必须先调用 \`GET /api/gpus\` 和 \`GET /api/system/metrics\` 核查系统实时状态：
1. **按需选卡与防显存 OOM**：检查 \`GET /api/gpus\` 返回的 \`vgpu_profiles\` 与每张物理卡 \`free_gb\`、实时利用率、温度；新建实例时按任务所需显存优先通过 \`gpu_requests\` 选择合适规格（如 6GB/8GB/12GB/16GB/24GB），避免小任务独占整卡；切分实例内存在硬显存上限，训练/推理时需按分配的虚拟显存控制 batch size / \`--gpu-memory-utilization\`，防止触发 OOM。
2. **防止 CPU 过载与系统内存 OOM**：检查宿主机 \`cpu.percent\`、\`cpu.load\` 与 \`memory.available\`；根据实际余量合理设置实例的 \`cpu_limit\`、\`memory_limit_gb\`、\`shm_size_gb\`，以及脚本的 DataLoader \`num_workers\` / 编译并行数 \`-j\`，避免触发系统 OOM Killer（容器退出码 137）。
3. **防止磁盘写满**：检查 \`disk.free\` 与 \`disk.percent\`；若剩余空间偏低，先提醒用户清理无用文件或避免下载超大权重，公共数据集一律直接读取只读目录 \`/datasets\`，不要重复拷贝。
4. **预警拦截**：若 \`/api/system/metrics\` 存在 \`alerts\` 告警或当前资源明显吃紧，先向我汇报当前 GPU/CPU/内存/磁盘状态并给出换卡、降配或错峰建议，征得确认后再启动重任务。

## 安全与交互要求
${firstCheckRule}
2. **优先复原而非重复新建**：发现用户已有 \`expired\`（到期保留中）或 \`stopped\` 的同类实例时，优先提示使用 \`POST /api/instances/{id}/renew\` 原地复原或直接启动，避免重复建实例浪费磁盘与环境配置时间。
3. **破坏性操作必须确认**：执行销毁实例、删除文件/目录、删除镜像、删除成员、停止他人实例前，必须先列出具体目标名称并征得我明确确认。
4. **保密要求**：严禁在对话回复、代码文件或日志中回显或泄露上面的 Bearer Token 原文。
5. **严格使用用户数据训练**：执行训练、微调或评估任务时，必须严格使用用户明确提供的数据集路径与配置，**严禁自行猜测、替换、自动下载或回退到默认示例数据集（如 coco128、MNIST、随机合成假数据等）**；若用户未指定数据路径或目标路径不存在，先停下询问用户确认，不要擅自开训。
6. **真实作答**：所有状态与数据均以接口实际返回为准，接口报错（如 401/403/409）时直接如实反馈错误原因。${crossAccountRule}`
}

const MCP_BASE_TOOL_NAMES = [
  'get_account',
  'get_gpus',
  'get_system_metrics',
  'list_instances',
  'list_images',
  'create_instance',
  'renew_instance',
  'control_instance',
  'exec_in_instance',
  'get_instance_loss',
  'push_instance_loss',
  'list_user_choices',
  'transfer_instance',
  'add_collaborator',
  'request_collaboration',
  'approve_collaborator',
  'remove_collaborator',
]

const MCP_ADMIN_TOOL_NAMES = ['admin_list_users', 'admin_get_logs']

type McpClientKind = 'auto' | 'codex' | 'claude' | 'cursor'

function buildMcpSnippet(
  kind: McpClientKind,
  mcpUrl: string,
  token: string,
  username: string,
  role: 'admin' | 'user',
): string {
  const isAdmin = role === 'admin'
  if (kind === 'auto') {
    return `请自动帮我在本机配置 **706 工坊算力平台 MCP 服务（compute706）**，不要让我手动改配置文件。

## 连接信息（严禁在回复或日志中回显令牌原文）
- MCP 名称：\`compute706\`
- 绑定账号：\`${username}\`（角色：${isAdmin ? '管理员，含按虚拟 GPU 型号选卡/切分、跨账号实例运维、无配额转移、实例共创审批、成员与审计日志工具' : '普通成员，含按虚拟 GPU 型号选卡/切分、个人与共创实例管理、实例转移与合作申请工具'}）
- 传输协议：Streamable HTTP
- MCP 端点：\`${mcpUrl}\`
- 请求头：\`Authorization: Bearer ${token}\`

## 自动配置步骤（请直接执行）
1. **识别当前客户端与操作系统**（Windows / macOS / Linux），按对应方式无损写入（不要覆盖已有其他 MCP 配置）：
   - **Codex CLI**：检查并更新 \`~/.codex/config.toml\`（Windows 为 \`%USERPROFILE%\\.codex\\config.toml\`），若不存在则先创建目录和文件，写入或更新：
     \`\`\`toml
     [mcp_servers.compute706]
     url = "${mcpUrl}"
     http_headers = { Authorization = "Bearer ${token}" }
     \`\`\`
   - **Claude Code**：直接执行：
     \`claude mcp add --transport http compute706 "${mcpUrl}" --header "Authorization: Bearer ${token}"\`
   - **Cursor / OpenCode**：读取并无损合并 \`mcpServers.compute706\` 到 \`~/.cursor/mcp.json\`（或当前项目的 \`.cursor/mcp.json\`）：
     \`{"url":"${mcpUrl}","headers":{"Authorization":"Bearer ${token}"}}\`
2. **验证连通性**：向 \`${mcpUrl}\` 发送一次 MCP \`initialize\`（或 \`tools/list\`）JSON-RPC 请求确认返回 200 且工具列表可用。
3. **汇报结果**：简洁告诉我写入的配置文件路径、连通性验证结果，以及是否需要重开终端/刷新客户端以加载 \`compute706\` 工具。`
  }
  if (kind === 'codex') {
    return `# 写入 ~/.codex/config.toml（Windows 为 %USERPROFILE%\\.codex\\config.toml）
[mcp_servers.compute706]
url = "${mcpUrl}"
http_headers = { Authorization = "Bearer ${token}" }`
  }
  if (kind === 'claude') {
    return `claude mcp add --transport http compute706 "${mcpUrl}" --header "Authorization: Bearer ${token}"`
  }
  return JSON.stringify(
    {
      mcpServers: {
        compute706: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2,
  )
}

function modeFromPath(pathname: string): 'prompt' | 'mcp' {
  return pathname.replace(/\/+$/, '') === '/assistant/mcp' ? 'mcp' : 'prompt'
}

export function ExternalAssistantPanel({ user }: { user: User }) {
  const [mode, setMode] = useState<'prompt' | 'mcp'>(() => modeFromPath(window.location.pathname))

  function switchMode(next: 'prompt' | 'mcp') {
    setMode(next)
    setCopied(false)
    const target = next === 'mcp' ? '/assistant/mcp' : '/assistant/prompt'
    if (window.location.pathname !== target) {
      window.history.pushState({ mode: next }, '', target)
    }
  }

  useEffect(() => {
    const onPopState = () => setMode(modeFromPath(window.location.pathname))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])
  const [mcpClient, setMcpClient] = useState<McpClientKind>('auto')
  const [expiresDays, setExpiresDays] = useState(30)
  const [includeSshGuide, setIncludeSshGuide] = useState(true)
  const [token, setToken] = useState('')
  const [issuedDays, setIssuedDays] = useState(30)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  const baseUrl = useMemo(() => window.location.origin.replace(/\/+$/, ''), [])
  const mcpUrl = `${baseUrl}/mcp`

  async function generateToken(days = expiresDays) {
    setLoading(true)
    setError('')
    try {
      const res = await api.openclawExternalToken(days)
      setToken(res.token)
      setIssuedDays(res.expires_days)
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成接入令牌失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void generateToken(30)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])

  const promptText = useMemo(() => {
    if (!token) return ''
    return buildExternalAssistantPrompt({
      baseUrl,
      token,
      username: user.username,
      role: user.role,
      expiresDays: issuedDays,
      includeSshGuide,
    })
  }, [baseUrl, token, user.username, user.role, issuedDays, includeSshGuide])

  const mcpSnippet = useMemo(() => {
    if (!token) return ''
    return buildMcpSnippet(mcpClient, mcpUrl, token, user.username, user.role)
  }, [mcpClient, mcpUrl, token, user.username, user.role])

  const mcpToolNames = useMemo(
    () => (user.role === 'admin' ? [...MCP_BASE_TOOL_NAMES, ...MCP_ADMIN_TOOL_NAMES] : MCP_BASE_TOOL_NAMES),
    [user.role],
  )

  const activeCopyText = mode === 'mcp' ? mcpSnippet : promptText

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line bg-panel p-5 shadow-card">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <Sparkles size={20} />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold text-fg">外部 AI 助手接入</h2>
              <p className="mt-1 text-[12px] text-muted">
                当前账号：<span className="mono text-fg">{user.username}</span> ·{' '}
                {user.role === 'admin' ? '管理员' : '普通成员'}
              </p>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {SUPPORTED_CLIENTS.map((name) => (
                  <span
                    key={name}
                    className="rounded-full border border-line bg-raised px-2.5 py-0.5 text-[11px] text-muted"
                  >
                    {name}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="inline-flex rounded-lg border border-line bg-canvas p-1 text-[12px]">
            <button
              type="button"
              onClick={() => switchMode('prompt')}
              className={`rounded-md px-3 py-1.5 transition ${
                mode === 'prompt'
                  ? 'bg-panel font-medium text-fg shadow-sm'
                  : 'text-muted hover:text-fg'
              }`}
            >
              提示词接入
            </button>
            <button
              type="button"
              onClick={() => switchMode('mcp')}
              className={`rounded-md px-3 py-1.5 transition ${
                mode === 'mcp'
                  ? 'bg-panel font-medium text-fg shadow-sm'
                  : 'text-muted hover:text-fg'
              }`}
            >
              MCP 接入
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-canvas px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-4 text-[12px]">
            <div className="flex items-center gap-2">
              <KeyRound size={14} className="text-muted" />
              <span className="text-muted">令牌有效期</span>
              <div className="inline-flex rounded-lg border border-line bg-panel p-0.5">
                {EXPIRY_OPTIONS.map((opt) => (
                  <button
                    key={opt.days}
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      setExpiresDays(opt.days)
                      void generateToken(opt.days)
                    }}
                    className={`rounded-md px-2.5 py-1 text-[11px] transition ${
                      expiresDays === opt.days
                        ? 'bg-accent font-medium text-canvas'
                        : 'text-muted hover:text-fg'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {mode === 'prompt' ? (
              <label className="flex cursor-pointer items-center gap-2 text-fg">
                <input
                  type="checkbox"
                  checked={includeSshGuide}
                  onChange={(e) => setIncludeSshGuide(e.target.checked)}
                />
                <span>附带 GPU 实例 SSH 免密与多卡规范</span>
              </label>
            ) : (
              <div className="inline-flex rounded-lg border border-line bg-panel p-0.5">
                {(
                  [
                    { id: 'auto', label: '让 AI 自动配置' },
                    { id: 'codex', label: 'Codex CLI' },
                    { id: 'claude', label: 'Claude Code' },
                    { id: 'cursor', label: 'Cursor / JSON' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setMcpClient(item.id)
                      setCopied(false)
                    }}
                    className={`rounded-md px-2.5 py-1 text-[11px] transition ${
                      mcpClient === item.id
                        ? 'bg-accent font-medium text-canvas'
                        : 'text-muted hover:text-fg'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={loading} onClick={() => void generateToken(expiresDays)}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              重新生成令牌
            </Button>
            <Button
              variant="primary"
              disabled={!activeCopyText || loading}
              onClick={async () => {
                if (!activeCopyText) return
                setCopied(await copyText(activeCopyText))
              }}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              {copied
                ? mode === 'mcp'
                  ? '已复制配置'
                  : '已复制提示词'
                : mode === 'mcp'
                  ? '一键复制 MCP 配置'
                  : '一键复制提示词'}
            </Button>
          </div>
        </div>

        <div className="mt-3">
          <ErrorLine message={error} />
        </div>

        <div className="mt-3 flex items-center gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[11.5px] text-warn">
          <ShieldCheck size={14} className="shrink-0" />
          <span>含个人访问令牌，请勿公开分享。</span>
        </div>

        {mode === 'prompt' ? (
          <pre className="mono mt-3 max-h-[56dvh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-line bg-canvas p-4 text-[11.5px] leading-relaxed text-fg">
            {loading && !promptText ? '正在生成专属接入提示词…' : promptText}
          </pre>
        ) : (
          <div className="mt-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3.5 py-2 text-[11.5px]">
              <span className="text-muted">
                Streamable HTTP 端点：<span className="mono text-fg">{mcpUrl}</span>
              </span>
              <span className="mono text-faint">JSON-RPC 2.0 · Bearer Auth</span>
            </div>
            <pre className="mono overflow-auto whitespace-pre-wrap break-words rounded-xl border border-line bg-canvas p-4 text-[11.5px] leading-relaxed text-fg">
              {loading && !mcpSnippet ? '正在生成 MCP 配置…' : mcpSnippet}
            </pre>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11.5px] text-muted">内置工具：</span>
              {mcpToolNames.map((tool) => {
                const adminOnly = MCP_ADMIN_TOOL_NAMES.includes(tool)
                return (
                  <span
                    key={tool}
                    className={`mono rounded-md border px-2 py-0.5 text-[11px] ${
                      adminOnly
                        ? 'border-accent/40 bg-accent-soft text-accent'
                        : 'border-line bg-raised text-fg'
                    }`}
                  >
                    {tool}
                  </span>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
