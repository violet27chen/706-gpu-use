# 706工坊算力平台

面向实验室/工坊内网的单机多用户 GPU 算力池管理平台。把多卡 Linux 服务器的物理 GPU 通过 Docker 容器分发给成员，用于模型训练、推理与图形桌面开发。GPU 数量、型号、显存、温度与利用率全部实时读取 `nvidia-smi`，增减卡无需改动代码或配置。

技术栈：Python 3 + FastAPI + SQLAlchemy + SQLite + Docker SDK + JWT + MCP；React 18 + Vite + TypeScript + Tailwind CSS + Lucide React。前端产物由 FastAPI 统一托管，单端口访问（默认 `80`）。

---

## 核心特性

- **实时硬件监控与预警**：3 秒静默刷新主机 CPU、内存、磁盘、系统负载、运行时间及全部物理 GPU 状态，超阈值自动在顶栏与概览页告警。
- **独立内网 IP 实例（ipvlan L2）**：每个实例从局域网 IP 池分配独立 IP，SSH 固定 `22` 端口、Web VNC 固定 `6080` 端口，无需宿主机端口映射；平台自动创建宿主机 `ipvl706` shim 接口与 `/32` 路由，实现宿主机与实例互通。
- **多系统基础与 GNOME 桌面镜像**：内置 Ubuntu 22.04/24.04、CentOS 7、Rocky Linux 9（CentOS 9 兼容）、PyTorch、TensorFlow、Transformers、CUDA、vLLM、Ollama 及 YOLO 全系列预设镜像；Ubuntu 22.04/24.04、CentOS 7、Rocky Linux 9 均支持一键切换为预装 GNOME + noVNC 的桌面镜像。
- **实例共创与零停机转移**：
  - **实例共创**：支持创建者直接添加合作者，或其他成员点击「申请共创」；创建者/管理员通过页面顶部待审批提示条或「合作者」弹窗一键通过/拒绝，合作者拥有启动、停止、重启、编辑、Web 终端、文件管理、桌面、提交镜像、查看 Loss 等完整使用权限，仅不可销毁或转移实例。
  - **实例转移**：创建者或管理员可将实例零停机转移给其他成员，保留容器运行状态与宿主机 `/data` 持久化目录。
- **实例租期与 14 天到期恢复**：支持自定义实例使用时长（默认 7 天，最长 10 年）；到期后自动停止并保留 14 天，期间可一键续期恢复，超期后才连同 `/data` 目录清理。
- **Web 终端、文件管理与训练 Loss 面板**：
  - 独立路由与分栏式 Web SSH 终端（真实容器 `bash` + Tab 补全 + 语法高亮）；
  - 可视化文件管理（浏览、上传、下载、新建目录、在线编辑文本）；
  - 训练 Loss 监控（自动扫描 `/data` 下常见训练日志并绘制曲线）。
- **AI 助手接入（MCP v1.4 + 提示词 + 微信 OpenClaw）**：
  - 内置标准 **MCP Streamable HTTP** 服务端（`/mcp`，协议 `2024-11-05` / `2025-03-26`，服务版本 `1.4.0`），提供 17 个成员工具（含实例启停、共创审批、转移、GPU/镜像查询等）与 2 个管理员专属工具，并按角色动态下发系统指令；
  - 支持外部 AI 提示词一键复制（单实例或全账号，按角色区分提示词）；
  - 内置专属微信助手（OpenClaw 容器编排与私聊控制）。
- **全页面独立路由**：所有主页面、子标签与实例终端均绑定独立 URL，支持直接打开、刷新保持、浏览器前进后退与登录后自动回跳。

---

## 页面路由表

| 路径 | 页面 / 视图 | 说明 |
| --- | --- | --- |
| `/login` | 登录页 | 账号登录，支持登录后回跳原访问路径 |
| `/register` | 自助注册页 | `ALLOW_REGISTRATION=true` 时开放 |
| `/dashboard` | 系统概览 | 主机资源监控、GPU 实时状态与告警 |
| `/instances` | 实例管理（全部） | 查看全部实例、创建实例、右键菜单、待审批共创条 |
| `/instances/mine` | 实例管理（我的与共创） | 仅显示本人拥有或参与共创的实例 |
| `/instances/others` | 实例管理（其他成员） | 查看其他成员实例，可一键申请共创 |
| `/instances/:id/terminal` | 实例 Web 终端 | 直达指定实例的 Web SSH 终端 |
| `/assistant` / `/assistant/prompt` | AI 助手（提示词接入） | 复制外部 AI 提示词（自动区分管理员/普通成员） |
| `/assistant/mcp` | AI 助手（MCP 接入） | 复制 `/mcp` 端点配置与 API Token |
| `/assistant/openclaw`（别名 `/openclaw`） | AI 助手（微信专属助手） | 启动与管理个人 OpenClaw 微信助手实例 |
| `/storage` | 文件管理 | 浏览和管理宿主机持久化 `/data` 文件 |
| `/images` | 镜像管理 | 查看本地镜像、拉取镜像、提交容器为新镜像 |
| `/users` | 成员管理（管理员） | 新建/启停/删除成员、重置密码、调整 GPU 与实例配额 |
| `/logs` | 操作日志（管理员） | 查看平台操作审计记录 |
| `/settings` | 账户设置 | 修改登录密码、切换亮暗主题 |
| `/guide`（别名 `/docs`） | 使用文档 | 交互式平台指南与宣传短片（支持 `#film` `#assistant` `#multi-gpu` `#storage-lease` `#loss`） |

---

## 目录结构

```text
.
├── Dockerfile                 # 多阶段构建：Node 构建前端 → Python 运行后端
├── docker-compose.yml         # 平台服务 compute，挂载 docker.sock / 数据卷 / nvidia-smi
├── .env.example               # 环境变量模板
├── README.md
├── backend/
│   ├── requirements.txt
│   └── app/
│       ├── main.py            # FastAPI 入口、启动对账、租期回收调度、SPA 托管
│       ├── config.py          # 全部配置项、网络自动探测、预设与桌面镜像清单
│       ├── database.py        # SQLAlchemy / SQLite 会话与自动迁移
│       ├── models.py          # User / Instance / InstanceCollaborator / OperationLog 等
│       ├── schemas.py         # Pydantic 请求与响应模型
│       ├── auth.py            # bcrypt + JWT + 角色权限依赖
│       ├── gpu.py             # nvidia-smi 实时采集
│       ├── docker_client.py   # GPU 透传、ipvlan 网络、初始化脚本、Labels 对账
│       ├── network_shim.py    # 宿主机 ipvlan shim 接口与实例 /32 路由
│       ├── serializers.py     # 实例/合作者/用户输出格式化
│       ├── utils.py           # 密码与令牌工具、操作日志
│       └── routers/
│           ├── auth.py        # 登录 / 注册 / 当前用户 / 改密
│           ├── gpus.py        # GPU 与主机指标
│           ├── instances.py   # 实例 CRUD、启停重启销毁、续期、转移、共创审批、Loss
│           ├── files.py       # 实例文件浏览与读写
│           ├── terminal.py    # WebSocket Web SSH 终端与补全
│           ├── images.py      # 本地镜像、拉取与容器提交
│           ├── users.py       # 成员与配额管理、用户选项列表
│           ├── mcp.py         # MCP v1.4 Streamable HTTP 服务端
│           ├── openclaw.py    # 微信 OpenClaw 专属助手管理
│           └── misc.py        # 预设镜像 / 操作日志 / 公开配置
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
5. 交互式生成 `.env`（访问地址 `PUBLIC_HOST`、端口 `API_PORT`、管理员账号密码、是否构建 GNOME 桌面镜像，支持选择全部 4 个 / 仅 Ubuntu / 仅 CentOS 7 + Rocky 9 / 跳过；实例网络留空自动探测）；
6. 运行 `deploy/preflight.sh` 预检并执行 `docker compose up -d --build`；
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

启动后访问 `http://<服务器IP>`（默认管理员 `admin` / `admin706`，请首次登录后在「账户设置」修改密码）。

---

## 预设镜像与 CentOS / 桌面镜像一键拉取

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
| `INSTANCE_NETWORK` | `706-lan` | 实例 ipvlan Docker 网络名 |
| `INSTANCE_NET_PARENT` | 自动探测 | 宿主机物理网卡；留空按默认路由网卡探测 |
| `INSTANCE_SUBNET` / `INSTANCE_GATEWAY` | 自动探测 | 实例局域网网段与网关 |
| `INSTANCE_IP_START` / `INSTANCE_IP_END` | 自动推导（`.100`–`.199`） | 实例静态 IP 池（请在路由器/DHCP 上排除） |
| `INSTANCE_SHIM_IFACE` / `INSTANCE_SHIM_IP` | `ipvl706` / `.250` | 宿主机与实例互通的 shim 接口与地址 |
| `INSTANCE_DEFAULT_DURATION_DAYS` | `7` | 新建实例默认租期（天），最长 `INSTANCE_MAX_DURATION_DAYS`（默认 `3650`） |
| `INSTANCE_RETENTION_DAYS` | `14` | 实例到期停止后的数据保留天数 |
| `HOST_DATA_DIR` | `./data` | 宿主机数据库目录（挂载到容器 `/app/data`） |
| `PRESET_REGISTRY` | `docker.m.daocloud.io` | 预设镜像主镜像站 |
| `IMAGE_PULL_MIRRORS` | 内置国内多站 | 主站失败时的回退镜像站列表（逗号分隔） |
| `ALLOW_REGISTRATION` | `true` | 是否开放登录页自助注册 |
| `REGISTER_MAX_GPUS` / `REGISTER_MAX_INSTANCES` | `2` / `3` | 自助注册用户默认配额 |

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

# 重启平台（修改 .env 后）
docker compose restart compute

# 备份数据库（每次启动也会自动备份到 data/backups/）
cp ./data/pool.db ./data/pool.db.bak

# 查看平台托管的全部实例容器
docker ps -a --filter label=workshop706.managed=true
```

---

## 注意事项

- 平台使用 `network_mode: host`，直接监听宿主机 `API_PORT`；实例容器通过 ipvlan L2 拥有独立局域网 IP，SSH（`22`）与 noVNC（`6080`）直接由实例 IP 提供服务，请在路由器/DHCP 服务器上预留实例 IP 池与 shim 地址。
- 宿主机持久化目录 `/data/gpu_users/<用户名>/<实例名>` 挂载到容器 `/data`；销毁实例只删除容器、保留数据目录（到期超过 14 天未续期的自动回收除外）。
- 若宿主机 NVIDIA 驱动的 `libnvidia-ml.so.1` 不在 `/usr/lib/x86_64-linux-gnu/`，请同步调整 `docker-compose.yml` 的挂载路径。
