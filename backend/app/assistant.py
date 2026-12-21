PLATFORM_API_GUIDE = """GET /api/auth/me 查看账号和配额
GET /api/gpus 查询 GPU 规格和单实例上限
GET /api/images 查询镜像和运行方式
GET /api/instances 查询实例状态、连接地址和租期
POST /api/instances 创建实例，GPU 使用 gpu_requests 提交规格 ID 和数量
POST /api/instances/{id}/{start|stop|restart|renew} 管理实例
POST /api/instances/{id}/exec 在 Linux 实例执行命令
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
        "创建前核对镜像和 GPU 规格。GPU 型号代表分配规格，物理卡型号可能不同。",
        "Windows 通过桌面连接，采用 CPU 运行。新建时需要设置桌面密码。",
        "已有实例优先恢复。使用用户指定的数据集，代码、权重和日志保存在 /data。",
        "先查看合作申请，再审批或撤回。销毁会清理实例数据，执行前确认目标。",
        "令牌、密码和私钥不得写入回复或日志。",
    ))
