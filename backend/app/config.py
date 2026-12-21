from __future__ import annotations

import ipaddress
import os
import shutil
import subprocess
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

DATA_DIR = Path(os.getenv("DATA_DIR", str(BASE_DIR / "data")))
DATA_DIR.mkdir(parents=True, exist_ok=True)

DB_PATH = DATA_DIR / "pool.db"
DATABASE_URL = os.getenv("DATABASE_URL", f"sqlite:///{DB_PATH}")

JWT_SECRET = os.getenv("JWT_SECRET", "706-workshop-change-this-secret")
JWT_EXPIRE_HOURS = int(os.getenv("JWT_EXPIRE_HOURS", "168"))

ADMIN_USER = os.getenv("ADMIN_USER", "admin")
ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "admin706")

# 自助注册：关闭后登录页不显示注册入口，接口也拒绝注册
ALLOW_REGISTRATION = os.getenv("ALLOW_REGISTRATION", "true").strip().lower() in (
    "1", "true", "yes", "on"
)
# 自助注册用户的默认最大实例数（0 表示不限制），管理员后续可在用户管理中调整
REGISTER_MAX_INSTANCES = min(50, max(0, int(os.getenv("REGISTER_MAX_INSTANCES", "0"))))

# 浏览器访问地址，用于生成 SSH / 桌面连接串
PUBLIC_HOST = os.getenv("PUBLIC_HOST", "172.16.221.23")
# 平台后端通过 SSH/SFTP 连接实例的地址（默认与浏览器访问地址相同；本机开发可设为 127.0.0.1）
SFTP_HOST = os.getenv("SFTP_HOST", PUBLIC_HOST)
API_PORT = int(os.getenv("API_PORT", "80"))
JOB_SFTP_PORT = int(os.getenv("JOB_SFTP_PORT", "2222"))

# 容器内看到的宿主机持久化目录；compose 中宿主机 /data/gpu_users 挂载到同一路径
GPU_USER_DIR = Path(os.getenv("GPU_USER_DIR", "/data/gpu_users"))
# 公共只读数据集目录（所有容器只读挂载到 /datasets）与公共模型/依赖缓存目录（挂载到 /cache）
SHARED_DATASETS_DIR = Path(os.getenv("SHARED_DATASETS_DIR", "/data/shared_datasets"))
SHARED_CACHE_DIR = Path(os.getenv("SHARED_CACHE_DIR", "/data/shared_cache"))
# 宿主机 /dev 只读映射路径（用于发现摄像头/串口/CAN等具身智能外设）
HOST_DEV_DIR = Path(os.getenv("HOST_DEV_DIR", "/host_dev"))
if os.name == "nt":
    if not GPU_USER_DIR.drive:
        GPU_USER_DIR = Path(os.path.abspath(GPU_USER_DIR))
    if not SHARED_DATASETS_DIR.drive:
        SHARED_DATASETS_DIR = Path(os.path.abspath(SHARED_DATASETS_DIR))
    if not SHARED_CACHE_DIR.drive:
        SHARED_CACHE_DIR = Path(os.path.abspath(SHARED_CACHE_DIR))

# 容器内预置国内加速源（pip / HuggingFace）
PIP_INDEX_URL = os.getenv("PIP_INDEX_URL", "https://pypi.tuna.tsinghua.edu.cn/simple").strip()
PIP_TRUSTED_HOST = os.getenv("PIP_TRUSTED_HOST", "pypi.tuna.tsinghua.edu.cn").strip()
HF_ENDPOINT = os.getenv("HF_ENDPOINT", "https://hf-mirror.com").strip()

# 空闲 GPU 判定阈值（利用率低于 5% 且显存低于 512 MiB 视为闲置）
IDLE_GPU_UTIL_THRESHOLD = int(os.getenv("IDLE_GPU_UTIL_THRESHOLD", "5"))
IDLE_GPU_MEM_MB_THRESHOLD = int(os.getenv("IDLE_GPU_MEM_MB_THRESHOLD", "512"))
# 默认空闲自动停机小时数（0 表示仅告警不自动停止，可在后台设置中修改）
DEFAULT_IDLE_STOP_HOURS = max(0, int(os.getenv("DEFAULT_IDLE_STOP_HOURS", "0")))

# 容器初始化（通过国内镜像安装 sshd / 桌面组件）最长等待秒数
INSTANCE_INIT_TIMEOUT = max(60, int(os.getenv("INSTANCE_INIT_TIMEOUT", "900")))

# 实例网络：容器通过 ipvlan L2 直接接入宿主机局域网（与宿主机同网段、独立内网 IP），
# 不再做端口映射；SSH 统一 22，桌面 noVNC 统一 6080。
# 迁移到新服务器时 INSTANCE_NET_PARENT / INSTANCE_SUBNET / INSTANCE_GATEWAY / IP 池 / shim 地址
# 留空即可：平台启动时按默认路由网卡自动探测（显式填写则优先使用配置值）。
def _detect_local_network() -> dict:
    if os.name == "nt" or shutil.which("ip") is None:
        return {}
    detected: dict = {}
    try:
        route = subprocess.run(
            ["ip", "-4", "route", "show", "default"],
            capture_output=True, text=True, timeout=3,
        ).stdout
        tokens = route.split()
        if "dev" in tokens:
            parent = tokens[tokens.index("dev") + 1]
            if parent and parent != "lo":
                detected["parent"] = parent
                addr = subprocess.run(
                    ["ip", "-4", "-o", "addr", "show", "dev", parent],
                    capture_output=True, text=True, timeout=3,
                ).stdout
                for item in addr.split():
                    if "/" in item and "." in item:
                        try:
                            detected["subnet"] = str(ipaddress.ip_interface(item).network)
                        except ValueError:
                            pass
                        break
        if "via" in tokens:
            detected["gateway"] = tokens[tokens.index("via") + 1]
    except Exception:  # noqa: BLE001
        pass
    return detected


def _derive_lan_pool(subnet: str, gateway: str) -> tuple[str, str, str]:
    """按子网推导默认 IP 池与 shim 地址：常规 /24 为 .100–.199 与 .250。"""
    try:
        net = ipaddress.ip_network(subnet, strict=False)
    except ValueError:
        return "", "", ""
    if net.version != 4 or net.num_addresses < 16:
        return "", "", ""
    base = int(net.network_address)
    last = base + net.num_addresses - 2  # 最后一个可用地址
    if last <= base + 1:
        return "", "", ""
    if base + 199 <= last:
        start, end = base + 100, base + 199
    else:
        span = last - base
        start, end = base + max(2, span // 3), base + max(3, span - max(1, span // 4))
        if end < start:
            end = start
        if end > last:
            end = last
    reserved = {gateway.strip(), str(ipaddress.ip_address(start)), str(ipaddress.ip_address(end))}
    pool_start, pool_end = str(ipaddress.ip_address(start)), str(ipaddress.ip_address(end))
    shim = ""
    for preferred in (250, 249, 251, 252, 253):
        candidate = base + preferred
        if base + 1 <= candidate <= last and str(ipaddress.ip_address(candidate)) not in reserved and not (start <= candidate <= end):
            shim = str(ipaddress.ip_address(candidate))
            break
    if not shim:
        for candidate in range(last, base, -1):
            text = str(ipaddress.ip_address(candidate))
            if text not in reserved and not (start <= candidate <= end):
                shim = text
                break
    return pool_start, pool_end, shim


_net_parent_env = os.getenv("INSTANCE_NET_PARENT", "").strip()
_net_subnet_env = os.getenv("INSTANCE_SUBNET", "").strip()
_net_gateway_env = os.getenv("INSTANCE_GATEWAY", "").strip()
_net_detected = (
    _detect_local_network()
    if not (_net_parent_env and _net_subnet_env and _net_gateway_env)
    else {}
)
_net_parent = _net_parent_env or _net_detected.get("parent") or "ens34"
_net_subnet = _net_subnet_env or _net_detected.get("subnet") or "172.16.221.0/24"
_net_gateway = _net_gateway_env or _net_detected.get("gateway") or "172.16.221.254"
_pool_start, _pool_end, _shim_ip = _derive_lan_pool(_net_subnet, _net_gateway)

INSTANCE_NETWORK = os.getenv("INSTANCE_NETWORK", "706-lan").strip()
INSTANCE_NET_PARENT = _net_parent
INSTANCE_SUBNET = _net_subnet
INSTANCE_GATEWAY = _net_gateway
INSTANCE_IP_START = os.getenv("INSTANCE_IP_START", "").strip() or _pool_start or "172.16.221.100"
INSTANCE_IP_END = os.getenv("INSTANCE_IP_END", "").strip() or _pool_end or "172.16.221.199"
INSTANCE_DNS = [
    item.strip() for item in os.getenv("INSTANCE_DNS", "223.5.5.5,114.114.114.114").split(",")
    if item.strip()
]
INSTANCE_SSH_PORT = 22
INSTANCE_DESKTOP_PORT = 6080

# 实例租期与到期保留策略：默认 7 天、最长 10 年（3650 天）、到期保留 14 天后连同 /data 清理
INSTANCE_DEFAULT_DURATION_DAYS = int(os.getenv("INSTANCE_DEFAULT_DURATION_DAYS", "7"))
INSTANCE_MAX_DURATION_DAYS = int(os.getenv("INSTANCE_MAX_DURATION_DAYS", "3650"))
INSTANCE_RETENTION_DAYS = int(os.getenv("INSTANCE_RETENTION_DAYS", "14"))
# 宿主机与 ipvlan 实例互通的 shim 接口（平台启动时自动创建，地址需避开 DHCP 与实例 IP 池）
INSTANCE_SHIM_IFACE = os.getenv("INSTANCE_SHIM_IFACE", "ipvl706").strip()
INSTANCE_SHIM_IP = os.getenv("INSTANCE_SHIM_IP", "").strip() or _shim_ip or "172.16.221.250"
INSTANCE_SHIM_READY_TIMEOUT = 20

# 前端产物目录（由多阶段构建拷入镜像）
FRONTEND_DIST = Path(os.getenv("FRONTEND_DIST", str(BASE_DIR.parent / "frontend" / "dist")))
if not FRONTEND_DIST.exists():
    FRONTEND_DIST = Path("/app/frontend_dist")

# 内网无海外出口，预设镜像统一走国内 Docker Hub 镜像站
PRESET_REGISTRY = os.getenv("PRESET_REGISTRY", "docker.m.daocloud.io").strip().rstrip("/")

# 镜像拉取回退：主镜像站失败时依次尝试国内加速站，最后回退 Docker Hub 官方名
_DEFAULT_MIRRORS = "docker.1ms.run,docker.xuanyuan.me,docker.m.daocloud.io,docker.1panel.live,hub.rat.dev"
IMAGE_PULL_MIRRORS = [
    mirror.strip().rstrip("/")
    for mirror in os.getenv("IMAGE_PULL_MIRRORS", _DEFAULT_MIRRORS).split(",")
    if mirror.strip()
]

# 预装 GNOME 桌面的镜像（deploy/desktop 构建并加载到宿主机本地 Docker），
# 支持 Ubuntu 22.04 / 24.04、CentOS 7、Rocky Linux 9，勾选桌面时按所选基础版本自动切换
DESKTOP_IMAGE_22 = os.getenv("DESKTOP_IMAGE_22", "workshop706/desktop:22.04").strip()
DESKTOP_IMAGE_24 = os.getenv(
    "DESKTOP_IMAGE_24", os.getenv("DESKTOP_IMAGE", "workshop706/desktop:24.04")
).strip()
DESKTOP_IMAGE_CENTOS7 = os.getenv("DESKTOP_IMAGE_CENTOS7", "workshop706/desktop:centos7").strip()
DESKTOP_IMAGE_ROCKY9 = os.getenv("DESKTOP_IMAGE_ROCKY9", "workshop706/desktop:rocky9").strip()
DESKTOP_IMAGE = DESKTOP_IMAGE_24
WINDOWS_VM_IMAGE = os.getenv("WINDOWS_VM_IMAGE", f"{PRESET_REGISTRY}/dockurr/windows:6.06").strip()
WINDOWS_VM_ALLOW_SOFTWARE = os.getenv("WINDOWS_VM_ALLOW_SOFTWARE", "true").strip().lower() in ("1", "true", "yes", "on")
WINDOWS_VM_WEB_PORT = 8006


def is_windows_image(image: str) -> bool:
    ref = (image or "").strip().lower()
    repo = ref.split("@", 1)[0].rsplit("/", 2)
    return bool(ref) and (
        ref == WINDOWS_VM_IMAGE.lower()
        or (len(repo) >= 2 and repo[-2] == "dockurr" and repo[-1].split(":", 1)[0] == "windows")
    )


def windows_vm_has_kvm() -> bool:
    return any((root / "kvm").is_char_device() for root in (Path("/host_dev"), Path("/dev")))


def windows_vm_unavailable_reason() -> str:
    if not any((root / "net/tun").is_char_device() for root in (Path("/host_dev"), Path("/dev"))):
        return "服务器没有提供 /dev/net/tun，无法启动 Windows 虚拟机"
    if not windows_vm_has_kvm() and not WINDOWS_VM_ALLOW_SOFTWARE:
        return "服务器未提供 KVM。需要启用嵌套虚拟化，或由管理员开启软件模拟。"
    return ""

# OpenClaw 多用户私聊实例默认配置（与宿主机同路径，保证 DooD 挂载一致）
OPENCLAW_IMAGE = os.getenv("OPENCLAW_IMAGE", f"{PRESET_REGISTRY}/openclaw/openclaw:latest").strip()
OPENCLAW_DATA_DIR = Path(os.getenv("OPENCLAW_DATA_DIR", "/data/openclaw"))
OPENCLAW_PORT_START = int(os.getenv("OPENCLAW_PORT_START", "19000"))
OPENCLAW_DEFAULT_MEMORY_MB = int(os.getenv("OPENCLAW_DEFAULT_MEMORY_MB", "1024"))

UBUNTU_2204_IMAGE = f"{PRESET_REGISTRY}/library/ubuntu:22.04"
UBUNTU_2404_IMAGE = f"{PRESET_REGISTRY}/library/ubuntu:24.04"
CENTOS_7_IMAGE = f"{PRESET_REGISTRY}/library/centos:7"
ROCKY_9_IMAGE = f"{PRESET_REGISTRY}/library/rockylinux:9"
HEADLESS_IMAGE_MAP = {
    CENTOS_7_IMAGE: "workshop706/headless:centos7",
    ROCKY_9_IMAGE: "workshop706/headless:rocky9",
}

# 基础系统镜像 → 对应版本预装 GNOME 桌面的镜像
DESKTOP_IMAGE_MAP = {
    UBUNTU_2204_IMAGE: DESKTOP_IMAGE_22,
    UBUNTU_2404_IMAGE: DESKTOP_IMAGE_24,
    CENTOS_7_IMAGE: DESKTOP_IMAGE_CENTOS7,
    ROCKY_9_IMAGE: DESKTOP_IMAGE_ROCKY9,
}


def desktop_image_for(image: str) -> str:
    """勾选桌面时，把支持桌面的基础镜像替换为同版本预装 GNOME 桌面的镜像；其余镜像原样返回。"""
    image = (image or "").strip()
    return DESKTOP_IMAGE_MAP.get(image, image)


def base_image_for(image: str) -> str:
    return next((base for base, desktop in DESKTOP_IMAGE_MAP.items() if desktop == image), image)


# 面向模型训练 / 推理的预设镜像：默认全部公开，带官方图标标识
_PRESETS = [
    # YOLO 系列主力训练 / 导出 / 调试镜像
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:latest",
        "label": "Ultralytics YOLO · 最新 GPU",
        "icon_key": "yolo",
        "description": "Ultralytics 官方最新 GPU 训练镜像，支持 YOLO11 / YOLOv10 / YOLOv9 / YOLOv8 / YOLO26 全系列检测、分割、姿态与 OBB 训练",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:latest-export",
        "label": "Ultralytics YOLO · GPU + 全量导出",
        "icon_key": "yolo",
        "description": "Ultralytics GPU 训练与全格式导出镜像，预装 ONNX / TensorRT / OpenVINO / TFLite 等部署转换依赖",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:latest-conda",
        "label": "Ultralytics YOLO · Conda GPU",
        "icon_key": "yolo",
        "description": "基于 Miniconda 的 PyTorch GPU + Ultralytics 环境，适合多 Conda 环境隔离与自定义科研依赖",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:latest-jupyter",
        "label": "Ultralytics YOLO · Jupyter",
        "icon_key": "yolo",
        "description": "预装 JupyterLab 与 Ultralytics 环境，适合交互式训练调试、指标分析与样本可视化",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:latest-python",
        "label": "Ultralytics YOLO · 轻量 Python",
        "icon_key": "yolo",
        "description": "精简版 Ultralytics Python 环境，体积小拉取快，适合数据清洗、脚本处理与轻量实验",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:latest-python-export",
        "label": "Ultralytics YOLO · 轻量导出",
        "icon_key": "yolo",
        "description": "精简版多格式模型导出镜像，内置 ONNX / CoreML / PaddlePaddle 等转换工具链",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:latest-cpu",
        "label": "Ultralytics YOLO · CPU",
        "icon_key": "yolo",
        "description": "Ultralytics 官方 CPU 镜像，适合无卡调试、数据集校验与轻量推理测试",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:8.3.9",
        "label": "Ultralytics YOLO 8.3 (YOLO11 稳定版)",
        "icon_key": "yolo",
        "description": "Ultralytics 8.3.9 锁定版本（YOLO11 稳定基线），适合论文复现与团队统一依赖版本",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/ultralytics:8.2.0",
        "label": "Ultralytics YOLO 8.2 (YOLOv8 稳定版)",
        "icon_key": "yolo",
        "description": "Ultralytics 8.2.0 锁定版本（YOLOv8 经典稳定版），兼容大量历史 YOLOv8 改进项目",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/yolov5:latest",
        "label": "YOLOv5 · 最新 GPU",
        "icon_key": "yolo",
        "description": "Ultralytics YOLOv5 官方最新 GPU 训练镜像，工业视觉检测与部署常用主力环境",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/yolov5:v7.0",
        "label": "YOLOv5 v7.0 · GPU",
        "icon_key": "yolo",
        "description": "YOLOv5 v7.0 经典稳定版 GPU 镜像（支持检测、分类与实例分割），广泛用于工业与竞赛基线",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/yolov5:v6.2",
        "label": "YOLOv5 v6.2 · GPU",
        "icon_key": "yolo",
        "description": "YOLOv5 v6.2 历史稳定版 GPU 镜像，兼容早期 YOLOv5 魔改代码库与旧权重",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/yolov5:v6.0",
        "label": "YOLOv5 v6.0 · GPU",
        "icon_key": "yolo",
        "description": "YOLOv5 v6.0 经典论文与工程基线 GPU 镜像",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/yolov5:latest-cpu",
        "label": "YOLOv5 · CPU",
        "icon_key": "yolo",
        "description": "YOLOv5 官方 CPU 镜像，适合无卡调试、标注检查与轻量推理测试",
    },
    {
        "image": f"{PRESET_REGISTRY}/ultralytics/yolov3:latest",
        "label": "YOLOv3 · GPU",
        "icon_key": "yolo",
        "description": "Ultralytics YOLOv3 PyTorch 官方 GPU 镜像，适合经典算法教学与对比基线实验",
    },
    # LeRobot 具身智能框架官方镜像
    {
        "image": f"{PRESET_REGISTRY}/huggingface/lerobot-gpu:latest",
        "label": "LeRobot · GPU（具身智能）",
        "icon_key": "huggingface",
        "description": "Hugging Face LeRobot 官方 GPU 训练镜像，预装 PyTorch CUDA 与具身智能模仿学习 / 强化学习 / VLA 策略训练环境",
    },
    {
        "image": f"{PRESET_REGISTRY}/huggingface/lerobot-cpu:latest",
        "label": "LeRobot · CPU（具身智能）",
        "icon_key": "huggingface",
        "description": "Hugging Face LeRobot 官方 CPU 镜像，适合机器人数据集处理、代码调试与控制脚本开发",
    },
    # ROS / ROS 2 机器人与仿真环境
    {
        "image": f"{PRESET_REGISTRY}/osrf/ros:jazzy-desktop-full",
        "label": "ROS 2 Jazzy · Desktop Full",
        "icon_key": "linux",
        "description": "ROS 2 Jazzy LTS 完整桌面仿真套件（Ubuntu 24.04，含 Gazebo / RViz2）",
    },
    {
        "image": f"{PRESET_REGISTRY}/osrf/ros:humble-desktop-full-jammy",
        "label": "ROS 2 Humble · Desktop Full",
        "icon_key": "linux",
        "description": "ROS 2 Humble LTS 完整桌面仿真套件（Ubuntu 22.04，工业与科研最常用版本）",
    },
    {
        "image": f"{PRESET_REGISTRY}/osrf/ros:noetic-desktop-full",
        "label": "ROS 1 Noetic · Desktop Full",
        "icon_key": "linux",
        "description": "ROS 1 Noetic 最终版完整套件，兼容历史机械臂、SLAM 与导航开源项目",
    },
    {
        "image": UBUNTU_2204_IMAGE,
        "label": "Ubuntu 22.04",
        "desktop_image": DESKTOP_IMAGE_22,
        "icon_key": "ubuntu",
        "description": "Ubuntu 22.04 LTS 基础系统环境，可选配 GNOME Web 桌面",
    },
    {
        "image": UBUNTU_2404_IMAGE,
        "label": "Ubuntu 24.04",
        "desktop_image": DESKTOP_IMAGE_24,
        "icon_key": "ubuntu",
        "description": "Ubuntu 24.04 LTS 基础系统环境，可选配 GNOME Web 桌面",
    },
    {
        "image": CENTOS_7_IMAGE,
        "label": "CentOS 7",
        "desktop_image": DESKTOP_IMAGE_CENTOS7,
        "icon_key": "centos",
        "description": "CentOS 7.9 经典企业级 Linux 基础环境，可选配 GNOME Web 桌面",
    },
    {
        "image": ROCKY_9_IMAGE,
        "label": "Rocky Linux 9 (CentOS 9 兼容)",
        "desktop_image": DESKTOP_IMAGE_ROCKY9,
        "icon_key": "rockylinux",
        "description": "Rocky Linux 9（CentOS 9 / RHEL 9 二进制兼容）基础系统环境，可选配 GNOME Web 桌面",
    },
    # PyTorch 多版本训练与编译镜像
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.6.0-cuda12.6-cudnn9-devel",
        "label": "PyTorch 2.6.0 · CUDA 12.6 devel",
        "icon_key": "pytorch",
        "description": "PyTorch 2.6.0 官方开发版（CUDA 12.6 / cuDNN 9 / nvcc），适合编译 FlashAttention 与自定义算子",
    },
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.5.1-cuda12.4-cudnn9-devel",
        "label": "PyTorch 2.5.1 · CUDA 12.4 devel",
        "icon_key": "pytorch",
        "description": "PyTorch 2.5.1 官方开发版（CUDA 12.4 / cuDNN 9 / nvcc），主流训练与源码编译环境",
    },
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime",
        "label": "PyTorch 2.5.1 · CUDA 12.4",
        "icon_key": "pytorch",
        "description": "PyTorch 2.5.1 官方运行时（CUDA 12.4 / cuDNN 9）",
    },
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.4.1-cuda12.4-cudnn9-runtime",
        "label": "PyTorch 2.4.1 · CUDA 12.4",
        "icon_key": "pytorch",
        "description": "PyTorch 2.4.1 官方运行时（CUDA 12.4 / cuDNN 9），高兼容稳定版本",
    },
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.4.0-cuda12.1-cudnn9-runtime",
        "label": "PyTorch 2.4.0 · CUDA 12.1",
        "icon_key": "pytorch",
        "description": "PyTorch 2.4.0 官方运行时（CUDA 12.1 / cuDNN 9）",
    },
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.3.1-cuda12.1-cudnn8-runtime",
        "label": "PyTorch 2.3.1 · CUDA 12.1",
        "icon_key": "pytorch",
        "description": "PyTorch 2.3.1 官方训练与推理运行时（CUDA 12.1 / cuDNN 8）",
    },
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.1.2-cuda12.1-cudnn8-runtime",
        "label": "PyTorch 2.1.2 · CUDA 12.1",
        "icon_key": "pytorch",
        "description": "PyTorch 2.1.2 官方运行时（CUDA 12.1 / cuDNN 8）",
    },
    {
        "image": f"{PRESET_REGISTRY}/pytorch/pytorch:2.0.1-cuda11.7-cudnn8-runtime",
        "label": "PyTorch 2.0.1 · CUDA 11.7",
        "icon_key": "pytorch",
        "description": "PyTorch 2.0.1 官方运行时（CUDA 11.7 / cuDNN 8），兼容经典视觉与强化学习项目",
    },
    # 大模型微调、分布式训练与推理框架
    {
        "image": f"{PRESET_REGISTRY}/hiyouga/llamafactory:latest",
        "label": "LLaMA-Factory · GPU",
        "icon_key": "huggingface",
        "description": "LLaMA-Factory 官方微调镜像，支持 LoRA / QLoRA / 全参数微调与可视化 WebUI",
    },
    {
        "image": f"{PRESET_REGISTRY}/vllm/vllm-openai:latest",
        "label": "vLLM · GPU",
        "icon_key": "vllm",
        "description": "vLLM 高吞吐大语言模型推理与 OpenAI 兼容服务镜像",
    },
    {
        "image": f"{PRESET_REGISTRY}/lmsysorg/sglang:latest",
        "label": "SGLang · GPU",
        "icon_key": "vllm",
        "description": "SGLang 高性能大语言模型与多模态视觉语言模型推理框架镜像",
    },
    {
        "image": f"{PRESET_REGISTRY}/ollama/ollama:latest",
        "label": "Ollama",
        "icon_key": "ollama",
        "description": "Ollama 本地大模型一键运行服务镜像",
    },
    {
        "image": f"{PRESET_REGISTRY}/huggingface/transformers-pytorch-gpu:latest",
        "label": "Transformers · PyTorch GPU",
        "icon_key": "huggingface",
        "description": "Hugging Face Transformers + PyTorch GPU 官方环境",
    },
    {
        "image": f"{PRESET_REGISTRY}/huggingface/transformers-pytorch-deepspeed-latest-gpu:latest",
        "label": "Transformers + DeepSpeed · GPU",
        "icon_key": "huggingface",
        "description": "Hugging Face + DeepSpeed 多卡分布式训练与 ZeRO 显存优化镜像",
    },
    {
        "image": f"{PRESET_REGISTRY}/huggingface/peft-gpu:latest",
        "label": "Hugging Face PEFT · GPU",
        "icon_key": "huggingface",
        "description": "Hugging Face PEFT 官方 GPU 镜像，面向 LoRA / DoRA / Prefix Tuning 高效微调",
    },
    {
        "image": f"{PRESET_REGISTRY}/huggingface/transformers-all-latest-gpu:latest",
        "label": "Transformers All · 多模态 GPU",
        "icon_key": "huggingface",
        "description": "Hugging Face 全量依赖 GPU 镜像，含视觉、语音与多模态扩展包",
    },
    # 飞桨 PaddlePaddle 与 TensorFlow
    {
        "image": f"{PRESET_REGISTRY}/paddlepaddle/paddle:3.0.0-gpu-cuda11.8-cudnn8.9-trt8.6",
        "label": "PaddlePaddle 3.0 · GPU",
        "icon_key": "python",
        "description": "飞桨 PaddlePaddle 3.0 GPU 镜像（含 TensorRT 8.6），适配 PaddleDetection / PaddleOCR / PaddleX",
    },
    {
        "image": f"{PRESET_REGISTRY}/paddlepaddle/paddle:2.6.2-gpu-cuda12.0-cudnn8.9-trt8.6",
        "label": "PaddlePaddle 2.6.2 · GPU",
        "icon_key": "python",
        "description": "飞桨 PaddlePaddle 2.6.2 GPU 镜像（CUDA 12.0 / cuDNN 8.9 / TensorRT 8.6）",
    },
    {
        "image": f"{PRESET_REGISTRY}/tensorflow/tensorflow:2.18.0-gpu",
        "label": "TensorFlow 2.18 · GPU",
        "icon_key": "tensorflow",
        "description": "TensorFlow 2.18 最新稳定版 GPU 官方镜像",
    },
    {
        "image": f"{PRESET_REGISTRY}/tensorflow/tensorflow:2.17.0-gpu-jupyter",
        "label": "TensorFlow 2.17 · GPU + Jupyter",
        "icon_key": "tensorflow",
        "description": "TensorFlow 2.17 GPU + JupyterLab 交互式开发官方镜像",
    },
    {
        "image": f"{PRESET_REGISTRY}/tensorflow/tensorflow:2.15.0-gpu",
        "label": "TensorFlow 2.15 · GPU",
        "icon_key": "tensorflow",
        "description": "TensorFlow 2.15 GPU 官方镜像",
    },
    # NVIDIA CUDA 底层开发与基础 Python/Conda 环境
    {
        "image": f"{PRESET_REGISTRY}/nvidia/cuda:12.6.3-cudnn-devel-ubuntu22.04",
        "label": "CUDA 12.6.3 · cuDNN devel",
        "icon_key": "nvidia",
        "description": "NVIDIA CUDA 12.6.3 + cuDNN 完整开发工具链（含 nvcc 编译器）",
    },
    {
        "image": f"{PRESET_REGISTRY}/nvidia/cuda:12.4.1-devel-ubuntu22.04",
        "label": "CUDA 12.4.1 · devel",
        "icon_key": "nvidia",
        "description": "NVIDIA CUDA 12.4.1 完整开发工具链（含 nvcc 编译器）",
    },
    {
        "image": f"{PRESET_REGISTRY}/nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04",
        "label": "CUDA 12.4.1 · cuDNN",
        "icon_key": "nvidia",
        "description": "NVIDIA CUDA 12.4.1 + cuDNN 运行时环境",
    },
    {
        "image": f"{PRESET_REGISTRY}/nvidia/cuda:12.1.1-cudnn8-devel-ubuntu22.04",
        "label": "CUDA 12.1.1 · cuDNN devel",
        "icon_key": "nvidia",
        "description": "NVIDIA CUDA 12.1.1 + cuDNN 8 开发版，适合 MMDetection / 3DGS / 点云算子源码编译",
    },
    {
        "image": f"{PRESET_REGISTRY}/nvidia/cuda:11.8.0-cudnn8-runtime-ubuntu22.04",
        "label": "CUDA 11.8 · cuDNN",
        "icon_key": "nvidia",
        "description": "NVIDIA CUDA 11.8 + cuDNN 8 运行时环境（兼容老版本依赖）",
    },
    {
        "image": f"{PRESET_REGISTRY}/continuumio/miniconda3:latest",
        "label": "Miniconda 3",
        "icon_key": "python",
        "description": "轻量 Conda 环境管理基础镜像，可自由创建多版本 Python 虚拟环境",
    },
    {
        "image": f"{PRESET_REGISTRY}/library/python:3.11-bookworm",
        "label": "Python 3.11 · Debian",
        "icon_key": "python",
        "description": "标准 Python 3.11 开发环境，适合数据处理、Web 服务与通用脚本",
    },
]
PRESET_IMAGES = [
    {
        "image": item["image"],
        "label": item["label"],
        "desktop_image": item.get("desktop_image", ""),
        "icon_key": item.get("icon_key", "docker"),
        "description": item.get("description", ""),
    }
    for item in _PRESETS
]

REGISTER_CODE = os.getenv("REGISTER_CODE", "").strip()

VALID_ICON_KEYS = (
    "yolo",
    "ubuntu",
    "centos",
    "rockylinux",
    "windows",
    "pytorch",
    "tensorflow",
    "huggingface",
    "nvidia",
    "vllm",
    "ollama",
    "python",
    "linux",
    "docker",
)


def infer_image_icon(image_ref: str) -> str:
    """根据镜像名自动推断官方 Logo 标识。"""
    text = (image_ref or "").lower()
    if is_windows_image(image_ref):
        return "windows"
    if "yolo" in text or "ultralytics" in text:
        return "yolo"
    if "vllm" in text:
        return "vllm"
    if "ollama" in text:
        return "ollama"
    if "huggingface" in text or "transformers" in text:
        return "huggingface"
    if "pytorch" in text or "torch" in text:
        return "pytorch"
    if "tensorflow" in text or "tf-" in text:
        return "tensorflow"
    if "nvidia" in text or "cuda" in text or "cudnn" in text:
        return "nvidia"
    if "centos" in text:
        return "centos"
    if "rocky" in text:
        return "rockylinux"
    if "ubuntu" in text or "desktop" in text:
        return "ubuntu"
    if "python" in text or "conda" in text or "anaconda" in text:
        return "python"
    if "debian" in text or "alpine" in text or "linux" in text:
        return "linux"
    return "docker"
