PLATFORM_API_GUIDE = """GET /api/auth/me 查看账号和配额
GET /api/gpus 查询 GPU 规格和单实例上限
GET /api/images 查询镜像和运行方式
GET /api/instances 查询实例状态、连接地址和租期
POST /api/instances 创建实例，GPU 使用 gpu_requests 提交规格 ID 和数量
POST /api/instances/{id}/{start|stop|restart|renew} 管理实例
GET /api/instances/{id}/services 查看服务状态。传 name 和 logs=true 查看指定服务日志
POST /api/instances/{id}/services 管理服务。传 name 和 action，动作有 enable、disable、start、stop、restart。enable 还需要 command 参数数组，可指定 workdir，默认 /data
POST /api/instances/{id}/exec 以实例 SSH 账号执行已授权的 Bash 命令
GET /api/instances/{id}/loss 查看训练记录
POST /api/instances/{id}/loss 上报训练记录
GET /api/instances/collaboration/requests 查看收到和发出的申请
POST /api/instances/{id}/collaborators/request 申请合作
DELETE /api/instances/{id}/collaborators/request 撤回自己的申请
POST /api/instances/{id}/collaborators/{user_id}/approve 同意申请
DELETE /api/instances/{id}/collaborators/{user_id} 拒绝申请、移除成员或退出共创
GET /api/users/choices 查询可转移的成员
POST /api/instances/{id}/transfer 转移实例
GET /api/storage/list 浏览个人文件"""

PLATFORM_ADMIN_API_GUIDE = """GET /api/users 查看成员和配额
GET /api/logs 查看操作日志
GET /api/users/settings 查看平台设置"""


def platform_instructions(role: str) -> str:
    access = (
        "你以管理员身份接入。中断他人的任务前先核对归属并确认。"
        if role == "admin"
        else "你以成员身份接入。管理本人和已加入共创的实例，可对其他实例申请合作。"
    )
    return "\n".join((
        access,
        "根据接口结果简短作答。只汇报结果、必要的错误和需要用户决定的事项。",
        "创建 Linux 实例前核对镜像和 GPU 规格。GPU 型号代表分配规格，物理卡型号可能不同。",
        "已有实例优先恢复。使用用户指定的数据集，代码、权重和日志保存在 /data。",
        "管理开机自启前先查服务状态。使用服务工具或服务接口，终端中用 706-service。enable 注册前台命令，start 立即启动，disable 取消自启，stop 停止进程。",
        "启动服务后核对状态和日志。中断正在运行的服务前核对影响。更换基础镜像后可从私有快照恢复旧环境。",
        "先查看合作申请，再审批或撤回。销毁会清理实例数据，执行前确认目标。",
        "令牌、密码和私钥不得写入回复或日志。",
    ))
