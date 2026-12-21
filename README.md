# 706工坊算力平台

单机版、多用户的内网 GPU 算力池管理平台。把一台多卡 Ubuntu 服务器的 GPU 通过 Docker 容器分发给工坊成员，用于模型训练与推理。GPU 总卡数、型号、显存全部实时读取 `nvidia-smi`，增减卡无需改代码或配置；用户配额上限也按真实物理卡数校验。

技术栈：Python 3 + FastAPI + SQLAlchemy + SQLite + Docker SDK + JWT；React 18 + Vite + TypeScript + Tailwind CSS + Lucide React。前端构建产物由 FastAPI 统一托管，单端口 `80` 访问。

---

## 目录结构

```
.
├── Dockerfile                 # 多阶段构建：Node 构建前端 → Python 运行后端
├── docker-compose.yml         # 唯一服务 compute，挂载 docker.sock / 数据卷 / nvidia-smi
├── .env.example               # 环境变量样例
├── README.md
├── backend/
│   ├── requirements.txt
│   └── app/
│       ├── main.py            # FastAPI 入口、启动初始化、SPA 托管
│       ├── config.py          # 全部可配置项
│       ├── database.py        # SQLAlchemy / SQLite 会话
│       ├── models.py          # User / Instance / OperationLog
│       ├── schemas.py         # Pydantic 请求体
│       ├── auth.py            # bcrypt 哈希 + JWT + 权限依赖
│       ├── gpu.py             # nvidia-smi 采集
│       ├── docker_client.py   # DeviceRequest 透传、ipvlan 网络、Labels 对账、初始化脚本
│       ├── network_shim.py    # 宿主机 ipvlan shim 接口与实例 /32 路由
│       ├── serializers.py     # 接口输出格式化
│       ├── utils.py           # 密码/令牌生成、操作日志
│       └── routers/
│           ├── auth.py        # 登录 / 当前用户 / 自助改密
│           ├── gpus.py        # GPU 实时状态
│           ├── instances.py   # 实例 CRUD 与启停重启销毁
│           ├── users.py       # 成员与配额管理
│           └── misc.py        # 镜像列表 / 操作日志
└── frontend/
    ├── package.json
    ├── vite.config.ts         # 本地开发 /api 代理到 127.0.0.1:8000
    ├── tailwind.config.js
    ├── postcss.config.js
    ├── tsconfig.json
    ├── index.html
    └── src/
        ├── main.tsx
        ├── App.tsx
        ├── api.ts             # Bearer Token 封装、401 全局处理
        ├── types.ts
        ├── index.css          # 工业控制台配色与字体
        ├── components/
        │   ├── Brand.tsx
        │   ├── Sidebar.tsx
        │   ├── Modals.tsx
        │   └── ui.tsx         # 按钮 / 徽标 / 表格键盘复制 / 弹窗
        └── pages/
            ├── LoginPage.tsx
            ├── DashboardPage.tsx
            ├── InstancesPage.tsx
            ├── UsersPage.tsx
            ├── LogsPage.tsx
            └── SettingsPage.tsx
deploy/
├── install.sh               # Ubuntu 新机一键部署（交互式）
├── preflight.sh             # 部署/迁移预检
├── autostart.sh             # 开机自启动脚本（crontab @reboot）
└── desktop/                 # 预装 GNOME 桌面的 Ubuntu 22.04/24.04 镜像构建
```

---

## 服务器前置条件

在 `172.16.221.23` 上确认：

1. Docker Engine + Docker Compose 插件已安装，当前用户 `rong` 在 `docker` 组中（或可用 `sudo`）。
2. NVIDIA 驱动已安装，`nvidia-smi` 可执行：
   ```bash
   nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits
   ```
3. **nvidia-container-toolkit 已安装并注册到 Docker**（GPU 透传必需）：
   ```bash
   curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
   curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | \
     sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | \
     sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
   sudo apt-get update
   sudo apt-get install -y nvidia-container-toolkit
   sudo nvidia-ctk runtime configure --runtime=docker
   sudo systemctl restart docker
   ```
4. 宿主机存在 `/data/gpu_users` 目录（compose 会自动创建，也可手动 `sudo mkdir -p /data/gpu_users && sudo chmod 775 /data/gpu_users`）。
5. 服务器可访问国内 Docker 镜像站（首次构建会拉取 `node:20-alpine`、`python:3.11-slim`，首次创建实例且本地无该镜像时才会拉取所选训练/推理镜像；之后直接复用本地镜像）。

---

## 部署

### 一键部署（Ubuntu 新机推荐）

把项目代码拷贝到新机后，在项目根目录执行：

```bash
bash deploy/install.sh
```

脚本全程交互式引导，从零装到平台可访问为止（镜像源全部自动配置，无需手工填写）：

1. 展示安装计划，输入 `y` 确认、输入 `no`（或任意其他内容）直接取消且不做任何修改；
2. 输入当前用户的 `sudo` 密码（仅保存在本次运行的进程内存中，校验后用于后续命令，不写入磁盘/日志）；
3. **自动选择并切换国内 apt 镜像**：探测阿里云 / 清华 / 中科大 / 华为云 / 北外速度，取最快的可用源替换 Ubuntu 官方源（原配置备份在 `/etc/apt/706-backup-sources`，失败时保留原源）；
4. 自动安装基础工具、Docker Engine 与 Docker Compose 插件；若尚未安装 NVIDIA 驱动会尝试安装 Ubuntu 推荐驱动（需要重启时提示重启后重新执行本脚本，已完成步骤会自动跳过）；
5. 安装并配置 `nvidia-container-toolkit`，把 nvidia runtime 注册到 Docker；
6. **自动配置 Docker 镜像加速站**：探测 `docker.m.daocloud.io` / `docker.1ms.run` / `docker.xuanyuan.me`，把可用站合并写入 `/etc/docker/daemon.json` 的 `registry-mirrors` 并重启 Docker（保留已有 `runtimes` 等配置）；同时校验 `.env` 的 `PRESET_REGISTRY`，不可用时自动换成其他可用镜像站（平台镜像构建、预设镜像、桌面镜像拉取都走它）；
7. 生成 `.env`：询问访问地址 `PUBLIC_HOST`、端口 `API_PORT`、管理员账号/密码、是否现在构建桌面镜像；JWT 密钥随机生成，实例网络参数留空自动探测；已有 `.env` 时默认保留；
8. 运行 `deploy/preflight.sh` 预检，然后 `docker compose up -d --build` 构建启动，轮询到平台返回 HTTP 200；
9. 自动安装 crontab `@reboot` 开机自启动，如启用了 ufw 则放行平台端口。

构建阶段（npm、pip、Debian apt）以及新建实例容器内（apt、pip）都已固定使用国内镜像源，部署完成后无需再手动配置任何镜像源。

脚本可重复执行：已安装的组件、已有 `.env`、已存在的自启动项都会自动跳过。部署失败会在对应步骤给出错误并退出。

### 手动部署

```bash
# 1. 进入项目目录
cd /path/to/706-compute

# 2. 生成环境变量文件
cp .env.example .env

# 3. 修改 .env（务必修改 JWT_SECRET 与默认管理员密码；实例网络配置可留空，自动探测）

# 4. 部署前预检（检查 Docker / GPU / nvidia runtime / ipvlan / 网卡网段 / 端口 / 桌面镜像等）
bash deploy/preflight.sh

# 5. 构建并启动
docker compose up -d --build
```

首次启动日志会打印管理员初始化信息：

```bash
docker compose logs -f compute
```

看到 `706工坊算力平台已启动，监听 0.0.0.0:80` 即可访问：

**http://172.16.221.23**

默认账号 `admin` / `admin706`，登录后立即在「账户设置」中修改密码。启动日志也会持续提示默认密码风险。

### 开机自启动

Docker 服务与平台容器均为开机自启（`docker.service` 已启用，容器重启策略为 `unless-stopped`），托管的实例容器同样为 `unless-stopped`。另提供 `deploy/autostart.sh`：等待 Docker 就绪后执行 `docker compose up -d` 并确认平台返回 200，由当前用户的 crontab `@reboot` 触发，确保平台在任何情况下都会在开机后拉起：

```bash
# 安装（当前登录用户需在 docker 组）
chmod +x deploy/autostart.sh
(crontab -l 2>/dev/null; echo "@reboot /bin/bash $(pwd)/deploy/autostart.sh >> $(pwd)/autostart.log 2>&1") | crontab -
crontab -l
```

启动日志写入项目目录下的 `autostart.log`。

### 迁移到新服务器（真机）

搬到真机服务器时，按下面顺序处理即可：

1. **准备系统环境**（建议 Ubuntu 22.04/24.04 LTS）
   - 安装 Docker Engine 与 Docker Compose 插件，把运维用户加入 `docker` 组并启用 `docker.service`；
   - 安装与 GPU 匹配的 NVIDIA 驱动，确认 `nvidia-smi` 正常；
   - 安装 `nvidia-container-toolkit`，执行 `nvidia-ctk runtime configure --runtime=docker` 并重启 Docker；
   - 确认内核带 `ipvlan` 模块（Linux 4.2+ 默认自带，`modinfo ipvlan` 可验证），建议使用有线物理网卡接入局域网。
2. **同步代码与数据**
   - 同步项目代码（`backend/`、`frontend/`、`deploy/`、`Dockerfile`、`docker-compose.yml`、`README.md`、`.env.example`），不要带 `node_modules`、`__pycache__`、`data`；
   - 需要保留旧用户/实例时，同步数据库目录（默认项目下 `data/`，含 `pool.db` 和 `backups/`）到新机器的 `HOST_DATA_DIR`，并同步 `/data/gpu_users/` 下的实例数据；
   - 重建桌面镜像（本地镜像不随代码迁移）：`PRESET_REGISTRY=docker.m.daocloud.io sh deploy/desktop/build.sh`。
3. **环境变量**
   - 更新 `.env` 中的 `PUBLIC_HOST`、`API_PORT`、`JWT_SECRET`、管理员密码等；
   - 实例网络的 `INSTANCE_NET_PARENT` / `INSTANCE_SUBNET` / `INSTANCE_GATEWAY` / `INSTANCE_IP_START` / `INSTANCE_IP_END` / `INSTANCE_SHIM_IP` 可以**全部留空**，平台启动时按默认路由自动探测（父网卡取默认路由网卡、网关取默认网关、子网取该网卡网段、IP 池取子网内 `.100–.199`、shim 取 `.250`）；若服务器有多张网卡（如管理口 + 业务口），显式填写接入局域网的网卡与网段；
   - 在路由器/DHCP 上预留 IP 池与 shim 地址，避免被自动分配；若交换机开启了端口安全、802.1X 或 IP-MAC 绑定，需放行“一个 MAC 对应多个 IP”的 ipvlan 模式（否则联系网络管理员）；
   - 迁移后的旧实例若 IP 不属于新服务器的 IP 池，平台启动时会自动清空旧 IP、按新网段重新分配并重建容器（`/data` 数据保留）；客户端上旧的实例 `known_hosts` 记录随 IP 变化自然失效，直接按平台新显示的命令连接即可。
4. **预检并启动**
   - `bash deploy/preflight.sh`（检查 Docker、GPU、nvidia runtime、ipvlan、父网卡、子网/网关、IP 池冲突、`706-lan` 网络残留、端口占用、数据目录、桌面镜像、自启动等，并输出建议的 `.env` 配置）；
   - `docker compose up -d --build`；
   - 重新安装开机自启动 crontab（见上一节，路径改为新机器项目目录）。

其他迁移注意点：

- 平台容器使用 `network_mode: host`，`docker-compose.yml` 未做端口映射；平台直接监听宿主机 `API_PORT`（默认 80）。若真机 80 已被其他服务占用，在 `.env` 设 `API_PORT=8080` 即可（访问地址变为 `http://服务器IP:8080`）。
- 实例的 SSHD（22）与 noVNC（6080）是容器独立 IP 直接暴露在局域网，不经过宿主机端口映射；宿主机本机防火墙对它们基本不生效，需要靠机房网络 ACL/安全组或实例自身系统来控制访问。
- Docker 默认 bridge 网段（`172.17.0.0/16`）如果与真机局域网网段重叠会引发路由问题；现有固定平台网络段 `10.250.250.0/24` 如与局域网冲突，可在 `docker-compose.yml` 中调整（平台已使用 host 网络，该网络仅作保留）。
- 旧服务器上若残留 `706-lan` Docker 网络且父网卡/网段与新配置不同，平台检测到无容器占用会自动重建，有容器占用时会明确报错并提示 `docker network rm 706-lan` 后再试。

---

## 使用流程

### 管理员

- **系统概览**：显示主机 CPU 使用率与核心数、内存（已用/可用/占比）、磁盘（已用/剩余/占比）、系统负载与运行时间，以及全部物理 GPU 的型号、显存、利用率、温度与占用实例；每 3 秒静默刷新。超过阈值时在页面顶部和全局顶栏显示预警（CPU / 内存 / 磁盘 / 负载 / GPU 温度 / GPU 显存）。
- **实例管理**：查看/启停/重启/销毁所有成员的实例。销毁弹窗会明确提示保留 `/workspace` 持久化目录。
- **成员管理**：新建成员、启停账号、重置密码、删除成员，逐人配置「最大可申请卡数」与「最大实例数」（卡数上限即宿主机真实物理卡数，后端同样校验）；配额修改失焦即保存。删除成员前需先销毁其名下实例；不能删除当前登录账号，且至少保留一个可用管理员；删除账号不删除 `/data/gpu_users/<用户名>` 下的持久化数据。
- **操作日志**：最近 200 条平台操作记录。

### 普通成员

- **系统概览**：可查看主机系统指标与预警；GPU 只显示空闲/占用状态，他人占用只显示「占用中」，不泄露容器内部信息。
- **实例管理**：只能创建、查看、启停、重启、销毁自己名下的实例，并受配额限制。
- **账户设置**：自助修改登录密码。

### 创建实例

表单字段：

| 字段 | 说明 |
| --- | --- |
| 实例名称 | 字母、数字、横线，例如 `train-exp-01` |
| 备注 | 可选 |
| 镜像 | 下拉只显示版本信息：Ubuntu 22.04 / Ubuntu 24.04、PyTorch、TensorFlow、Transformers、CUDA、vLLM、Ollama，或自定义镜像名；Ubuntu 22.04 与 24.04 各有一个对应的桌面镜像 |
| GPU 卡号 | 勾选一张或多张；已被占用的卡不可选，数量不限 |
| SSH 用户名 | 默认 `root`；也可自定义（如 `dev`），非 root 用户会在容器初始化时自动创建并赋予 sudo |
| SSH 端口 | 固定 `22`（每个实例有独立内网 IP，不映射宿主机端口，无需也不能填写） |
| SSH 密码 | **必填，由创建者自行设置**；不做强度限制 |
| 桌面环境（Ubuntu GNOME · Web VNC） | 可选，默认关闭；勾选后自动把所选的 Ubuntu 22.04 / 24.04 切换为同版本预装 GNOME 的桌面镜像，取消勾选则回到基础镜像 |

创建成功后弹出凭据面板：显示按你填写的用户名与实例 IP 生成的 SSH 命令（`ssh 用户名@实例IP`）和密码，请妥善保存。

- 实例网络：通过 Docker **ipvlan L2** 直接接入宿主机所在局域网（与宿主机同网段），每个实例从 IP 池（默认 `172.16.221.100–172.16.221.199`）分配独立内网 IP，**不做任何宿主机端口映射**
- SSH 端口：统一 `22`（`ssh 用户名@实例IP`），不再有 `2201–2299` 之类的宿主机映射端口，也不会与宿主机 `22` 端口冲突
- 桌面端口：统一 `6080`（`http://实例IP:6080/vnc.html?autoconnect=1&resize=scale`，仅勾选桌面环境时启用），不再占用宿主机 `8901–8999`
- 实例与宿主机互通：平台启动时自动在宿主机创建 ipvlan shim 接口 `ipvl706`（地址 `172.16.221.250`）并为每个实例 IP 添加 `/32` 路由，平台即可通过该 IP 的 `22` 端口连接实例做 SFTP/文件管理/自愈探测；实例之间也可直接二层互通
- **DHCP 提示**：请在机房路由器/DHCP 服务器上把实例 IP 池（默认 `.100–.199`）和 shim 地址（`.250`）排除出自动分配范围；平台分配 IP 前也会先 ping 探测，跳过已被占用的地址
- 持久化目录：宿主机 `/data/gpu_users/<用户名>/<实例名>` → 容器 `/data`，容器根目录即默认工作目录
- 实例编辑只做原地修改（名称、备注、SSH 用户名、SSH 密码），**不会重建或重启容器**，容器内文件与 `/data` 数据全部保留；GPU 与桌面在创建后不可修改，需新建实例
- 每个实例的操作列末尾有「AI提示词接入」按钮（右键菜单同样可用）：弹窗显示实例名、SSH 用户名、实例 IP 和端口，并生成一段可直接复制的提示词。提示词会引导 AI 先检查连通性和本地密钥，必要时生成专用 ed25519 密钥并指导你把公钥加入实例，只有在你告知免密完成且 AI 自行验证免密登录成功后，才开始操作实例；提示词要求 AI 一站式连续完成连通性检查、密钥准备、免密验证，避免每步都停下来问“是否继续”；未配置免密时会先确认用户本机操作系统（Windows 的 PowerShell/CMD、macOS、Linux 分别给出对应命令，无法确定时先询问），再引导用户把公钥加入实例并等待“免密已完成”后自行验证；同时允许根据实际检查结果跳过已完成步骤，避免因固定顺序出错。提示词还要求每个实例使用独立命名的专用密钥和专用 `known_hosts`，所有 ssh 命令显式带 `-p 22` 与 `-i/-o` 隔离参数，只写入实例内的 `authorized_keys`，禁止改动本机的 `authorized_keys`、`known_hosts`、`~/.ssh/config`、ssh-agent，也禁止连接平台宿主机 `172.16.221.23:22`，避免与宿主机及其他实例冲突。
- 实例在后台完成镜像拉取与容器启动：列表先显示「初始化中」，完成后变为「运行中」；拉取或启动失败会变为「初始化失败」并显示原因，可销毁后重试。容器启动脚本自动安装/启动 `sshd`（允许密码登录）；通过 Docker Labels 写入 owner、gpu_ids、实例 IP、ssh_port、desktop_port，用于与数据库自动对账。

SSH 连接示例：

```bash
ssh root@172.16.221.100
```

> 旧版通过 `172.16.221.23:2201` 端口映射创建的实例，平台启动时会自动迁移到独立 IP（重建容器，宿主机 `/data/gpu_users` 下的数据保留）。

---

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_USER` | `admin` | 首次启动创建的管理员账号 |
| `ADMIN_PASSWORD` | `admin706` | 首次启动管理员密码，请立即修改 |
| `JWT_SECRET` | 内置字符串 | 生产环境必须改为长随机串 |
| `PUBLIC_HOST` | `172.16.221.23` | 平台访问地址（旧版实例无独立 IP 时的回退地址） |
| `API_PORT` | `80` | 平台监听端口（host 网络直接绑定宿主机端口，80 被占用时可改） |
| `INSTANCE_NETWORK` | `706-lan` | 实例 ipvlan 网络名（平台启动时自动创建） |
| `INSTANCE_NET_PARENT` | 自动探测（回退 `ens34`） | 宿主机物理网卡（ipvlan 父接口）；留空按默认路由网卡自动探测 |
| `INSTANCE_SUBNET` / `INSTANCE_GATEWAY` | 自动探测（回退 `172.16.221.0/24` / `172.16.221.254`） | 实例所在局域网网段与网关；留空按父网卡地址与默认网关自动探测 |
| `INSTANCE_IP_START` / `INSTANCE_IP_END` | 自动推导（`/24` 为 `.100` / `.199`） | 实例静态 IP 池（请与 DHCP 池错开） |
| `INSTANCE_DNS` | `223.5.5.5,114.114.114.114` | 实例容器使用的 DNS |
| `INSTANCE_SHIM_IFACE` / `INSTANCE_SHIM_IP` | `ipvl706` / 自动推导（`/24` 为 `.250`） | 宿主机与 ipvlan 实例互通用的 shim 接口与地址 |
| `HOST_DATA_DIR` | `./data` | 宿主机数据库目录（挂载到容器 `/app/data`）；服务器建议填绝对路径如 `/opt/706compute/data` |
| `PRESET_REGISTRY` | `docker.m.daocloud.io` | 预设 GPU 镜像的国内 Docker Hub 镜像站 |
| `JWT_EXPIRE_HOURS` | `168` | 令牌有效期（小时，在 compose 中按需添加） |
| `ALLOW_REGISTRATION` | `true` | 是否开放登录页自助注册；设为 `false` 则只能由管理员创建账号 |
| `REGISTER_MAX_GPUS` | `2` | 自助注册用户的默认最大可申请卡数（实际按宿主机物理 GPU 总数收敛） |
| `REGISTER_MAX_INSTANCES` | `3` | 自助注册用户的默认最大实例数 |
| `IMAGE_PULL_MIRRORS` | 空 | 镜像拉取回退站，逗号分隔；主镜像站和官方名都失败时依次尝试 |
| `ALERT_CPU_WARN` / `ALERT_CPU_CRIT` | `85` / `95` | CPU 使用率预警 / 严重阈值（%） |
| `ALERT_MEM_WARN` / `ALERT_MEM_CRIT` | `85` / `95` | 内存使用率预警 / 严重阈值（%） |
| `ALERT_DISK_WARN` / `ALERT_DISK_CRIT` | `85` / `95` | 磁盘使用率预警 / 严重阈值（%） |
| `ALERT_LOAD_WARN` / `ALERT_LOAD_CRIT` | `1.5` / `2.5` | 1 分钟负载相对核心数的预警 / 严重倍数 |
| `ALERT_GPU_TEMP_WARN` / `ALERT_GPU_TEMP_CRIT` | `80` / `88` | GPU 温度预警 / 严重阈值（°C） |
| `ALERT_GPU_MEM_WARN` / `ALERT_GPU_MEM_CRIT` | `90` / `96` | GPU 显存占用率预警 / 严重阈值（%） |

### 无海外出口环境的镜像配置

项目已全量使用国内源，服务器无需任何科学上网环境：

- 构建基础镜像：`docker.m.daocloud.io/library/node:20-alpine`、`docker.m.daocloud.io/library/python:3.11-slim`
- npm：`--registry=https://registry.npmmirror.com`
- pip：`--index-url https://pypi.tuna.tsinghua.edu.cn/simple`
- 构建阶段 apt：Debian 源替换为阿里云镜像
- 用户容器内 apt：Ubuntu/Debian 源自动替换为阿里云镜像
- 预设镜像：Ubuntu / PyTorch / TensorFlow / Transformers / CUDA / vLLM / Ollama 统一加 `docker.m.daocloud.io/` 前缀，通过 `PRESET_REGISTRY` 可切换

创建实例时**先检查本地镜像**：本地已有同名镜像（或同一镜像的等价名字，如带/不带镜像站前缀）就直接使用，**不会再拉取**，也不会联网；只有本地确实不存在时才自动拉取。拉取顺序优先内网可用的镜像站，最后才回退 Docker Hub 官方名；拉取后按填写的镜像名打标签，因此实例记录的镜像地址保持不变。拉取或容器启动失败时实例标记为「初始化失败」并在列表显示具体原因，不会一直停在「初始化中」。

界面主题默认跟随操作系统明暗模式，也可在「账户设置」中固定为亮色或深色，选择保存在浏览器本地。

### Web SSH 与实例桌面

实例列表的 SSH 列提供一键复制的原生 `ssh` 命令，旁边的终端图标会在右侧展开 Web SSH 分栏（默认收起）；拖动分栏与主区域之间的细线可调整宽度，宽度会被记住，点击标题栏的 × 收起。终端固定使用暗色配色，不受全局亮色主题影响。

后端通过 Docker exec socket 与 WebSocket 双向桥接，在容器内启动交互式 **bash**（`/bin/bash`），输入、光标、历史、快捷键全部由 bash readline 原生控制，支持终端尺寸同步和权限校验（普通成员只能连接自己的实例）。镜像内没有 bash 时会直接报错，不会静默降级为 sh。

命令行实时高亮由终端装饰层实现（命令、选项、路径、字符串、变量、操作符分色），不接管输入。按 `Tab` 调用容器内 bash 的 `compgen` 提供真实命令/文件/目录补全：唯一匹配直接写入命令行，多个匹配列出候选并填入最长公共前缀。

预装 GNOME 桌面的镜像有两份：`workshop706/desktop:22.04` 与 `workshop706/desktop:24.04`（均预装 ubuntu-session / gnome-shell / Nautilus / GNOME Terminal / 设置 / 中文字体、Xvfb、x11vnc、noVNC 与 openssh-server，构建期已完成桌面配置与字体缓存）。在服务器项目目录执行 `sh deploy/desktop/build.sh` 可同时重新构建两份镜像。创建实例时「镜像」下拉选择 Ubuntu 22.04 或 24.04，勾选「桌面」会自动切换为同版本桌面镜像（不勾选则是基础系统镜像），实例独立 IP 的 `6080` 端口直接提供 noVNC（`http://实例IP:6080/vnc.html`），启动时无需再 apt 安装桌面组件，几十秒内进入桌面（进度与阶段实时显示在实例列表）；打开 noVNC 即是带顶部栏、Dock、壁纸和应用的真实 Ubuntu 桌面，容器通过 NetworkManager 接入 ipvlan 局域网（桌面顶部显示已联网，内置 curl/ping），并预装 Ubuntu 字体（终端为 Ubuntu Sans Mono / Ubuntu Mono），组件状态可查看容器内 `/var/log/706-init.log` 与 `/var/log/706-gnome.log`。若对自定义的非桌面镜像勾选桌面，初始化阶段仍会回退为在线安装 GNOME 组件。仅当存在启用桌面的实例时，实例列表才会出现顶部「实例桌面」按钮；列表「桌面」列和该按钮都可打开 Web VNC 并在多个桌面实例间切换。

修改账号密码、注册开关或 JWT_SECRET 后需要 `docker compose restart compute`；已签发的令牌在密钥变更后会失效。

### 自助注册

登录页在 `ALLOW_REGISTRATION=true` 时显示「还没有账号？自助注册」。注册用户自动获得普通成员角色和上述默认配额，登录后可在「设置」中自行改密；管理员可在「用户管理」中随时调整其配额、禁用账号或重置密码。如需仅由管理员统一开户，把 `.env` 中 `ALLOW_REGISTRATION` 设为 `false` 并重启服务即可，接口侧也会同步拒绝注册请求。

---

## 运维命令

```bash
# 查看状态
docker compose ps

# 查看日志
docker compose logs -f compute

# 重启 / 停止
docker compose restart compute
docker compose down

# 备份数据库（平台每次启动也会自动备份到 data/backups/，保留最近 10 份）
cp ./data/pool.db ./data/pool.db.bak

# 数据持久化：容器内 DATA_DIR 固定为 /app/data，挂载到宿主机 ${HOST_DATA_DIR:-./data}；
# 宿主机实例目录 /data/gpu_users 挂载到容器 /workspace。
# 只要不删除这两个宿主机目录，重启、docker compose down / up、重建平台镜像都不会丢数据。
# 启动日志会打印数据库绝对路径与已有用户/实例数量，可用于确认连到了正确的库。

# 查看平台托管的实例容器
docker ps -a --filter label=workshop706.managed=true

# 本地开发（后端 8000 + 前端 5173）
cd backend && uvicorn app.main:app --reload --port 8000
cd frontend && npm install && npm run dev
```

API 交互文档：`http://172.16.221.23/docs`（Bearer Token 授权）。

---

## 注意事项

- 后端容器只读挂载宿主机的 `/usr/bin/nvidia-smi` 与 `/usr/lib/x86_64-linux-gnu/libnvidia-ml.so.1`。若你的驱动把 NVML 库放在其他路径，请相应修改 `docker-compose.yml` 的挂载源路径。
- 平台自身容器不占用 GPU；它只通过 `docker.sock` 管理用户容器。
- 用户容器以 `root` 运行，默认工作目录为 `/`，宿主机数据目录挂载到容器 `/data`，销毁实例只删容器、不删数据目录。
- 容器首次启动时若镜像内没有 `sshd`，会自动 `apt-get install openssh-server`，因此创建实例时服务器需要能访问软件源。
- 平台重启时会用 Docker Labels 对账：修正数据库中实例状态、标记容器丢失的实例为「已停止」，未登记容器仅计数不处理。
