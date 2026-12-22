<div align="center">
  <img src="frontend/public/logo.svg" width="80" height="80" alt="706工坊算力平台" />
  <h1>706工坊算力平台</h1>
  <p>面向实验室 / 工坊内网的单机多用户 GPU 算力池管理平台</p>
  <p>
    <img src="frontend/public/nvidia-logo.svg" width="16" height="16" alt="NVIDIA" />
    <strong>NVIDIA vGPU / CUDA</strong> · Python 3.11 + FastAPI · React 18 · Docker ipvlan L2 · MCP v1.8.0
  </p>
</div>

把多卡 Linux 服务器的 GPU 算力通过 Docker 容器按需分发给成员，用于模型训练、推理与图形桌面开发。物理 GPU 数量、型号、显存、温度与利用率实时读取 `nvidia-smi`，增减卡无需改动代码或配置。

技术栈：Python 3 + FastAPI + SQLAlchemy + SQLite + Docker SDK + JWT + MCP + C (`lib706vgpu.so`)；React 18 + Vite + TypeScript + Tailwind CSS + Lucide React。前端产物由 FastAPI 统一托管，单端口访问（默认 `80`）。

---

## 核心特性

- **多规格 GPU 分配与显存限额（`lib706vgpu.so`）**
  - 支持按显卡型号与数量申请（24GB 宿主机自动提供 4GB `GTX 1650`、6GB `RTX 3050`、8GB `RTX 4060` / `RTX 3070` / `RTX 5060`、10GB `RTX 3080`、12GB `RTX 3060` / `RTX 4070` / `RTX 5070`、16GB `RTX 4060 Ti` / `RTX 4080` / `RTX 5060 Ti` / `RTX 5070 Ti` / `RTX 5080` / `Tesla T4`、20GB `RTX A4500`、24GB `RTX 3090` / `RTX 4090 D` / `L4`；大显存宿主机自动扩展至 32GB `RTX 5090`、48GB `RTX 6000 Ada`、80GB `A100` / `H100`），支持同实例多型号混选；
  - **弹性共享调度**。每个实例至多分配宿主机物理卡总数，同一实例的多张 GPU 分配在不同的物理卡上。调度优先选择剩余分配额度充足的卡，额度不足时允许跨实例超卖。实际分配受卡型容量、用户配额和 IP 池约束。
  - **容器内 NVML / CUDA 拦截库**。`lib706vgpu.so` 通过预加载拦截相关接口，报告分配的型号与显存限额。Linux x86-64 拦截库兼容 CentOS 7 的 glibc 2.17。管理员的「系统概览」显示真实物理卡。同一物理卡上的进程仍会竞争物理显存，规格库存数字用于容量参考。
- **角色分级概览**
  - **管理员**在「系统概览」查看 Docker 状态、主机运行时间、CPU、内存、磁盘和负载。物理 GPU 卡片默认展示利用率、温度、功耗和显存用量，可展开查看趋势、占用实例和进程，也可展开告警查看详情。通过「我的实例」切换到个人视图。
  - **普通成员**在「我的概览」查看实例与配额。个人和共创实例按状态排列，运行中的实例可直接打开终端或已启用的桌面。SSH、镜像、资源配置和 GPU 规格列表按需展开，临期和到期实例在页首提醒。管理员的「我的实例」使用同一视图。
- **独立内网 IP 实例（ipvlan L2）**：每个实例从局域网 IP 池分配独立 IP，SSH 固定 `22` 端口、Web VNC 固定 `6080` 端口，无需宿主机端口映射；平台自动创建宿主机 `ipvl706` shim 接口与 `/32` 路由，实现宿主机与实例互通。
- **系统与桌面镜像**。Ubuntu 22.04/24.04、CentOS 7、Rocky Linux 9 支持预装 GNOME 和 noVNC 的桌面。
- **实例环境保留**。重启和调整资源会保留容器内的文件与软件。更换基础镜像时，旧环境会保存为私有镜像，实例的 `/data` 挂载会继续使用。
- **实例服务自启**。用 `706-service` 注册服务。实例启动后，服务以实例 SSH 账号运行。
- **实例共创与零停机转移**：
  - **实例共创**：支持创建者直接添加合作者，或其他成员点击「申请共创」；创建者/管理员通过页面顶部待审批提示条或「合作者」弹窗一键通过/拒绝，合作者拥有启动、停止、重启、编辑、Web 终端、文件管理、桌面、提交镜像、查看 Loss 等完整使用权限，仅不可销毁或转移实例；
  - **实例转移**：创建者或管理员可将实例零停机转移给其他成员，保留容器运行状态与宿主机 `/data` 持久化目录。
- **实例租期、空闲回收与 14 天到期恢复**：支持自定义实例使用时长（默认 7 天，最长 10 年）；到期后自动停止并保留 14 天，期间可一键续期恢复，超期后才连同 `/data` 目录清理；支持后台 GPU 空闲检测告警与可选自动停机。
- **Web 终端、文件管理、内置 SFTP 与训练 Loss 面板**：
  - 分栏式 Web SSH 终端使用实例 SSH 账号登录，支持 Bash 原生补全、历史、快捷键和全屏程序；
  - 可视化文件管理（浏览、上传、下载、新建目录、在线编辑文本）及内置 SFTP 服务（默认端口 `2222`）；
  - 公共只读数据集 `/datasets` 与公共缓存 `/cache` 自动挂载；
  - 训练 Loss 监控（自动扫描 `/data` 下常见训练日志并绘制曲线）。
- **AI 助手接入**。`/mcp` 提供 Streamable HTTP，服务版本 `1.8.0`，支持查询 GPU、镜像和实例、管理租期、处理合作申请、查询服务日志和管理开机自启。
- **全页面独立路由**：所有主页面、子标签与实例终端均绑定独立 URL，支持直接打开、刷新保持、浏览器前进后退与登录后自动回跳。

---

## 页面路由表

| 路径 | 页面 / 视图 | 说明 |
| --- | --- | --- |
| `/login` | 登录页 | 账号登录，支持登录后回跳原访问路径 |
| `/register` | 自助注册页 | `ALLOW_REGISTRATION=true` 时开放 |
| `/dashboard` | 系统概览 / 我的概览 | 管理员查看主机资源和 GPU 实时指标，可展开趋势、占用详情和告警。普通成员查看个人实例、配额和 GPU 规格。 |
| `/instances` | 实例管理（全部） | 查看全部实例、按型号创建实例、右键菜单、待审批共创条 |
| `/instances/mine` | 实例管理（我的与共创） | 仅显示本人拥有或参与共创的实例 |
| `/instances/others` | 实例管理（其他成员） | 查看其他成员实例，可一键申请共创 |
| `/instances/:id/terminal` | 实例 Web 终端 | 直达指定实例的 Web SSH 终端 |
| `/assistant` / `/assistant/prompt` | AI 助手（提示词接入） | 复制外部 AI 提示词（自动区分管理员/普通成员） |
| `/assistant/mcp` | AI 助手（MCP 接入） | 复制 `/mcp` 端点配置与 API Token |
| `/assistant/openclaw`（别名 `/openclaw`） | AI 助手（微信专属助手） | 启动与管理个人 OpenClaw 微信助手实例 |
| `/assistant/test` | 对话测试 | 管理员使用已保存的全局默认配置验证模型回复 |
| `/storage` | 文件管理 | 浏览和管理宿主机持久化 `/data` 文件 |
| `/images` | 镜像管理 | 查看本地镜像、拉取镜像、提交容器为新镜像 |
| `/users` | 成员管理（管理员） | 新建/启停/删除成员、重置密码、调整实例配额 |
| `/logs` | 操作日志（管理员） | 查看平台操作审计记录 |
| `/settings` | 账户设置 | 修改登录密码、查看个人配额、切换亮暗主题 |
| `/guide`（别名 `/docs`） | 使用文档 | 概览、实例连接、数据和租期、训练与助手指南。支持 `#overview` `#instances` `#storage-lease` `#multi-gpu` `#loss` `#assistant` `#film`。 |

---

## 目录结构

```text
.
├── Dockerfile                 # 三阶段构建：Node 构建前端 + GCC 编译 lib706vgpu.so → Python 运行后端
├── docker-compose.yml         # 平台服务 compute，挂载 docker.sock / 数据卷 / nvidia-smi
├── .env.example               # 环境变量模板
├── README.md
├── backend/
│   ├── requirements.txt
│   ├── vgpu/
│   │   └── libvgpu.c          # NVML / CUDA / dlsym 显存切分与显卡型号改写拦截库源码
│   └── app/
│       ├── main.py            # FastAPI 入口、vGPU 库同步、启动对账、SPA 托管
│       ├── config.py          # 全部配置项、网络自动探测、预设与桌面镜像清单
│       ├── database.py        # SQLAlchemy / SQLite 会话与自动迁移
│       ├── models.py          # User / Instance / InstanceCollaborator / OperationLog 等
│       ├── schemas.py         # Pydantic 请求与响应模型
│       ├── auth.py            # bcrypt + JWT + 角色权限依赖
│       ├── gpu.py             # nvidia-smi 实时采集
│       ├── vgpu.py            # GPU 规格目录、弹性共享调度、拦截库同步与环境变量构建
│       ├── monitor.py         # GPU 历史采集、OOM 检测与空闲回收后台线程
│       ├── sftp_server.py     # 内置 SFTP 文件传输服务
│       ├── docker_client.py   # GPU 挂载、lib706vgpu.so 注入、ipvlan 网络、初始化脚本与对账
│       ├── network_shim.py    # 宿主机 ipvlan shim 接口与实例 /32 路由
│       ├── serializers.py     # 实例/合作者/用户输出格式化（含配额可读标签）
│       ├── utils.py           # 密码与令牌工具、操作日志
│       └── routers/
│           ├── auth.py        # 登录 / 注册 / 当前用户 / 改密
│           ├── gpus.py        # GPU 型号库存与管理员主机监控接口
│           ├── instances.py   # 实例 CRUD、启停重启销毁、续期、转移、共创审批、Loss
│           ├── files.py       # 实例文件浏览与读写
│           ├── storage.py     # 持久化目录与公共数据集管理
│           ├── terminal.py    # WebSocket 与实例 SSH 终端
│           ├── images.py      # 本地镜像、拉取与容器提交
│           ├── users.py       # 成员与配额管理、用户选项列表
│           ├── mcp.py         # MCP Streamable HTTP 服务端
│           ├── openclaw.py    # 微信 OpenClaw 专属助手管理
│           └── misc.py        # 预设镜像 / 操作日志 / 管理员系统指标 / 公开配置
├── frontend/
│   ├── package.json
│   ├── vite.config.ts         # 本地开发 /api 代理到 127.0.0.1:8000
│   ├── public/                # 静态资源（含使用文档宣传视频）
│   └── src/
│       ├── App.tsx            # 路由分发、登录态与终端独立路由
│       ├── api.ts             # Bearer Token 封装与全部后端 API
│       ├── types.ts           # TypeScript 类型定义
│       ├── components/        # Sidebar / Modals / ExternalAssistantPanel / Terminal 等
│       └── pages/             # Dashboard / Instances / OpenClaw / Storage / Images / Users / Logs / Settings / Guide / Login
└── deploy/
    ├── install.sh             # Ubuntu 新机一键部署脚本（交互式）
    ├── pull-presets.sh        # 预设镜像一键拉取（支持全部 / centos / ubuntu / yolo 及 --with-desktop）
    ├── preflight.sh           # 部署/迁移前环境预检
    ├── autostart.sh           # 开机自启动脚本（crontab @reboot）
    └── desktop/
        ├── build.sh           # GNOME 桌面镜像构建脚本（支持 24.04 / 22.04 / centos7 / rocky9）
        ├── Dockerfile         # Ubuntu 22.04 / 24.04 GNOME 桌面
        ├── Dockerfile.centos7 # CentOS 7 GNOME 桌面
        └── Dockerfile.rocky9  # Rocky Linux 9 GNOME 桌面
```

---

## 快速部署

### 1. 一键部署（Ubuntu 新机推荐）

将代码拉取或拷贝到服务器后，在项目根目录执行：

```bash
bash deploy/install.sh
```

脚本全程交互式引导，自动完成国内源加速，无需科学上网：

1. 自动探测并切换最快的国内 Ubuntu apt 镜像（原源备份到 `/etc/apt/706-backup-sources`）；
2. 安装基础依赖、Docker Engine 与 Docker Compose 插件；
3. 检查并安装 NVIDIA 驱动（如需重启会提示，重启后重跑脚本会自动跳过已完成步骤）及 `nvidia-container-toolkit`；
4. 自动探测可用国内 Docker 镜像加速站并合并写入 `/etc/docker/daemon.json`；
5. 交互式生成 `.env`（访问地址 `PUBLIC_HOST`、端口 `API_PORT`、管理员账号密码、是否构建 GNOME 桌面镜像；实例网络留空自动探测）；
6. 运行 `deploy/preflight.sh` 预检并执行 `docker compose up -d --build`（自动构建前端并编译 `lib706vgpu.so`）；
7. 自动预拉取平台预设镜像（含 Ubuntu、CentOS 7、Rocky Linux 9 与 YOLO 全系列，设置 `SKIP_PREPULL=1` 可跳过）；
8. 按选择构建对应 GNOME 桌面镜像；
9. 安装 `crontab @reboot` 开机自启动并在启用 `ufw` 时放行平台端口。

### 2. 手动部署

```bash
cp .env.example .env
# 修改 .env 中的 PUBLIC_HOST / JWT_SECRET / ADMIN_PASSWORD（网络参数可留空自动探测）
bash deploy/preflight.sh
docker compose up -d --build
```

启动后访问 `http://<服务器IP>`。如果修改了 `API_PORT`，在访问地址中加上该端口。首次启动前，在 `.env` 中设置独立的管理员强密码和随机 `JWT_SECRET`。控制台启动时会自动将内置 `lib706vgpu.so` 同步到 `/data/gpu_users/.706_vgpu/lib706vgpu.so`，供新建 GPU 实例只读挂载。

---

## 实例内服务自启

在实例终端注册前台运行的命令。自启注册随实例保留，在下次启动或重启时生效。

```bash
cd /data
706-service enable myapp -- bash /data/start.sh
706-service start myapp
706-service status
706-service logs myapp
```

`706-service stop myapp` 停止当前进程。`706-service disable myapp` 取消下次自启。

AI 助手可通过 `get_instance_services` 查看状态和日志，通过 `manage_instance_service` 注册自启或启停进程。提示词接入和微信助手使用同一组服务接口。

## 预设镜像与 CentOS / 桌面镜像一键拉取

服务器可预构建仅包含 OpenSSH 的 CentOS 7 和 Rocky Linux 9 镜像。平台会优先使用本地 `workshop706/headless:centos7` 和 `workshop706/headless:rocky9`，无桌面实例启动时无需联网安装 OpenSSH。

```bash
docker build -f deploy/headless/Dockerfile --build-arg BASE_IMAGE=docker.m.daocloud.io/library/centos:7 -t workshop706/headless:centos7 .
docker build -f deploy/headless/Dockerfile --build-arg BASE_IMAGE=docker.m.daocloud.io/library/rockylinux:9 -t workshop706/headless:rocky9 .
```

平台内置 `deploy/pull-presets.sh`，自动读取 `backend/app/config.py` 中的 `PRESET_IMAGES` 并支持国内镜像站自动回退：

```bash
# 拉取全部预设基础镜像（含 Ubuntu / CentOS 7 / Rocky Linux 9 / PyTorch / YOLO 等）
sudo bash deploy/pull-presets.sh

# 一键拉取 CentOS 7 + Rocky Linux 9（CentOS 9 兼容）基础镜像
sudo bash deploy/pull-presets.sh centos

# 一键拉取 CentOS 7 + Rocky Linux 9 并构建对应的 GNOME 桌面镜像
sudo bash deploy/pull-presets.sh centos --with-desktop

# 一键拉取 Ubuntu 22.04/24.04 并构建对应的 GNOME 桌面镜像
sudo bash deploy/pull-presets.sh ubuntu --with-desktop

# 仅拉取 YOLO 系列训练镜像
sudo bash deploy/pull-presets.sh yolo

# 拉取全部预设镜像并构建全部 4 个 GNOME 桌面镜像
sudo bash deploy/pull-presets.sh --with-desktop
```

也可以单独构建指定的 GNOME 桌面镜像：

```bash
# 构建全部 4 个：workshop706/desktop:24.04 / 22.04 / centos7 / rocky9
PRESET_REGISTRY=docker.m.daocloud.io sh deploy/desktop/build.sh

# 只构建 CentOS 7 与 Rocky Linux 9 桌面镜像
PRESET_REGISTRY=docker.m.daocloud.io sh deploy/desktop/build.sh centos7 rocky9
```

---

## 关键环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / `admin706` | 首次启动初始化的管理员账号与密码 |
| `JWT_SECRET` | 内置值 | 生产环境必须改为长随机字符串 |
| `PUBLIC_HOST` / `API_PORT` | 自动探测 / `80` | 平台访问地址与监听端口（`network_mode: host`） |
| `JOB_SFTP_PORT` | `2222` | 平台内置 SFTP 服务监听端口 |
| `INSTANCE_NETWORK` | `706-lan` | 实例 ipvlan Docker 网络名 |
| `INSTANCE_NET_PARENT` | 自动探测 | 宿主机物理网卡；留空按默认路由网卡探测 |
| `INSTANCE_SUBNET` / `INSTANCE_GATEWAY` | 自动探测 | 实例局域网网段与网关 |
| `INSTANCE_IP_START` / `INSTANCE_IP_END` | 自动推导（`.100`–`.199`） | 实例静态 IP 池（请在路由器/DHCP 上排除） |
| `INSTANCE_SHIM_IFACE` / `INSTANCE_SHIM_IP` | `ipvl706` / `.250` | 宿主机与实例互通的 shim 接口与地址 |
| `INSTANCE_DEFAULT_DURATION_DAYS` | `7` | 新建实例默认租期（天），最长 `INSTANCE_MAX_DURATION_DAYS`（默认 `3650`） |
| `INSTANCE_RETENTION_DAYS` | `14` | 实例到期停止后的数据保留天数 |
| `DEFAULT_IDLE_STOP_HOURS` | `0` | GPU 空闲自动停机小时数（`0` 表示仅告警不自动停止） |
| `GPU_USER_DIR` | `/data/gpu_users` | 宿主机与控制台容器同路径的实例持久化目录（兼存 `.706_vgpu/lib706vgpu.so`） |
| `SHARED_DATASETS_DIR` / `SHARED_CACHE_DIR` | `/data/shared_datasets` / `/data/shared_cache` | 所有实例共享的只读数据集目录与模型/依赖缓存目录 |
| `HOST_DATA_DIR` | `./data` | 宿主机数据库目录（挂载到容器 `/app/data`） |
| `PRESET_REGISTRY` | `docker.m.daocloud.io` | 预设镜像主镜像站 |
| `IMAGE_PULL_MIRRORS` | 内置国内多站 | 主站失败时的回退镜像站列表（逗号分隔） |
| `ALLOW_REGISTRATION` | `true` | 是否开放登录页自助注册 |
| `REGISTER_MAX_INSTANCES` | Compose 默认 `3` | 自助注册用户默认最大实例数（`0` 表示不限制） |

---

## 本地开发与常用运维

```bash
# 后端本地开发（8000）
cd backend && uvicorn app.main:app --reload --port 8000

# 前端本地开发（5173，自动代理 /api）
cd frontend && npm install && npm run dev

# 查看平台状态与日志
docker compose ps
docker compose logs -f compute

# 修改 .env 后应用配置
docker compose up -d compute

# 更新源码后重新构建并应用
docker compose up -d --build compute

# 备份数据库（每次启动也会自动备份到 data/backups/）
cp ./data/pool.db ./data/pool.db.bak

# 查看平台托管的全部实例容器
docker ps -a --filter label=workshop706.managed=true
```

---

## 注意事项

- 平台使用 `network_mode: host`，直接监听宿主机 `API_PORT`；实例容器通过 ipvlan L2 拥有独立局域网 IP，SSH（`22`）与 noVNC（`6080`）直接由实例 IP 提供服务，请在路由器/DHCP 服务器上预留实例 IP 池与 shim 地址。
- 宿主机实例数据目录通常为 `/data/gpu_users/<用户名>/<实例名>`，默认挂载到容器 `/data`。手动销毁会删除容器并清理实例数据目录，操作前请导出需要保留的文件。租期到期时会先停机，默认保留 14 天供续期恢复，超过保留期后自动清理。
- 若通过 `docker cp` 热更新 `backend/vgpu/libvgpu.c` 而未重跑 `docker compose up -d --build`，需在控制台容器内重新执行 `gcc -shared -fPIC -O2 -Wall -o /app/vgpu/lib706vgpu.so /app/vgpu/libvgpu.c -ldl` 并重启控制台以自动同步到 `/data/gpu_users/.706_vgpu/lib706vgpu.so`。
- 若宿主机 NVIDIA 驱动的 `libnvidia-ml.so.1` 不在 `/usr/lib/x86_64-linux-gnu/`，请同步调整 `docker-compose.yml` 的挂载路径。
