from __future__ import annotations

from typing import Annotated, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator


class LoginRequest(BaseModel):
    username: str
    password: str


class RegisterRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    display_name: str = Field(default="", max_length=64)
    password: str = Field(min_length=4, max_length=128)
    register_code: str = Field(default="", max_length=64)


class UpdateProfileRequest(BaseModel):
    username: Optional[str] = Field(default=None, min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    display_name: Optional[str] = Field(default=None, max_length=64)
    avatar: Optional[str] = Field(default=None, max_length=260000)


class ChangePasswordRequest(BaseModel):
    old_password: str
    new_password: str = Field(min_length=4, max_length=128)


class CreateUserRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    display_name: str = Field(default="", max_length=64)
    password: str = Field(min_length=4, max_length=128)
    role: str = "user"
    max_instances: int = Field(default=0, ge=0, le=50)
    max_gpus: int = Field(default=0, ge=0, le=32)


class UpdateUserRequest(BaseModel):
    display_name: Optional[str] = Field(default=None, max_length=64)
    is_active: Optional[bool] = None
    role: Optional[str] = None
    max_instances: Optional[int] = Field(default=None, ge=0, le=50)
    max_gpus: Optional[int] = Field(default=None, ge=0, le=32)


class ResetPasswordRequest(BaseModel):
    new_password: Optional[str] = Field(default=None, min_length=4, max_length=128)


class AdminSettingsRequest(BaseModel):
    allow_registration: Optional[bool] = None
    register_max_instances: Optional[int] = Field(default=None, ge=0, le=50)
    register_max_gpus: Optional[int] = Field(default=None, ge=0, le=32)
    idle_stop_hours: Optional[int] = Field(default=None, ge=0, le=168)
    register_code: Optional[str] = Field(default=None, max_length=64)


class MountItem(BaseModel):
    source: str = Field(default="", max_length=512)
    target: str = Field(min_length=2, max_length=255)
    readonly: bool = False


class GpuSpecRequest(BaseModel):
    profile_id: str = Field(min_length=1, max_length=64)
    count: int = Field(ge=1, le=32)


class CreateInstanceRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9-]+$")
    note: str = Field(default="", max_length=512)
    image: str = Field(min_length=1, max_length=255)
    gpu_ids: List[int] = Field(default_factory=list)
    gpu_requests: List[GpuSpecRequest] = Field(default_factory=list)
    gpu_shared: bool = True
    cpu_limit: int = Field(default=0, ge=0, le=256)
    memory_limit_gb: int = Field(default=0, ge=0, le=2048)
    shm_size_gb: int = Field(default=0, ge=0, le=512)
    devices: List[str] = Field(default_factory=list)
    mounts: List[MountItem] = Field(default_factory=list)
    ssh_user: str = Field(default="root", pattern=r"^[a-z_][a-z0-9_-]{0,31}$")
    ssh_port: Optional[int] = Field(default=None, ge=1024, le=65535)
    ssh_password: str = Field(min_length=1, max_length=128)
    desktop_enabled: bool = False
    duration_days: int = Field(default=7, ge=1, le=3650)


class RenewInstanceRequest(BaseModel):
    days: int = Field(default=7, ge=1, le=3650)
    start_after: bool = False


class TransferInstanceRequest(BaseModel):
    target_user_id: int = Field(ge=1)


class AddCollaboratorRequest(BaseModel):
    user_id: int = Field(ge=1)


class RequestCollaborationRequest(BaseModel):
    note: str = Field(default="", max_length=255)


class UpdateInstanceRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=64, pattern=r"^[A-Za-z0-9-]+$")
    note: Optional[str] = Field(default=None, max_length=512)
    image: Optional[str] = Field(default=None, min_length=1, max_length=255)
    gpu_ids: Optional[List[int]] = None
    gpu_requests: Optional[List[GpuSpecRequest]] = None
    gpu_shared: Optional[bool] = None
    cpu_limit: Optional[int] = Field(default=None, ge=0, le=256)
    memory_limit_gb: Optional[int] = Field(default=None, ge=0, le=2048)
    shm_size_gb: Optional[int] = Field(default=None, ge=0, le=512)
    devices: Optional[List[str]] = None
    mounts: Optional[List[MountItem]] = None
    ssh_user: Optional[str] = Field(default=None, pattern=r"^[a-z_][a-z0-9_-]{0,31}$")
    ssh_password: Optional[str] = Field(default=None, max_length=128)
    desktop_enabled: Optional[bool] = None
    apply_restart: bool = False


class ExecInstanceRequest(BaseModel):
    command: str = Field(min_length=1, max_length=16384)
    workdir: str = Field(default="/data", max_length=512)
    timeout: int = Field(default=60, ge=1, le=600)


INSTANCE_SERVICE_NAME_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$"
ServiceArgument = Annotated[str, Field(max_length=4096, pattern=r"^[^\x00]*$")]


class InstanceServiceQuery(BaseModel):
    name: Optional[str] = Field(default=None, pattern=INSTANCE_SERVICE_NAME_PATTERN)
    logs: bool = False


class InstanceServiceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    action: Literal["enable", "disable", "start", "stop", "restart"]
    name: str = Field(pattern=INSTANCE_SERVICE_NAME_PATTERN)
    command: List[ServiceArgument] = Field(default_factory=list, max_length=64)
    workdir: str = Field(default="/data", max_length=512, pattern=r"^/[^\x00]*$")

    @model_validator(mode="after")
    def validate_command(self) -> "InstanceServiceRequest":
        if self.action == "enable":
            if not self.command or not self.command[0].strip():
                raise ValueError("启用自启时需要提供前台命令")
        elif self.command:
            raise ValueError("仅启用自启时允许提供命令")
        return self


class CreateJobRequest(BaseModel):
    name: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9-]+$")
    image: str = Field(min_length=1, max_length=255)
    command: str = Field(default="", max_length=2048)
    auto_start: bool = True
    source_paths: List[str] = Field(default_factory=list)
    gpu_count: int = Field(default=1, ge=0, le=16)
    gpu_shared: bool = True
    cpu_limit: int = Field(default=0, ge=0, le=256)
    memory_limit_gb: int = Field(default=0, ge=0, le=2048)
    shm_size_gb: int = Field(default=0, ge=0, le=512)


class CreateImageRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    image_ref: str = Field(min_length=1, max_length=255)
    icon_key: str = Field(default="", max_length=32)
    description: str = Field(default="", max_length=512)
    visibility: str = Field(default="private")
    pull_now: bool = False


class UpdateImageRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=128)
    icon_key: Optional[str] = Field(default=None, max_length=32)
    description: Optional[str] = Field(default=None, max_length=512)
    visibility: Optional[str] = None


class CommitInstanceRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    tag: str = Field(default="", max_length=64)
    icon_key: str = Field(default="", max_length=32)
    description: str = Field(default="", max_length=512)
    visibility: str = Field(default="private")


class FileMkdirRequest(BaseModel):
    path: str


class FileRenameRequest(BaseModel):
    path: str
    new_path: str


class StoragePathsRequest(BaseModel):
    paths: List[str] = Field(default_factory=list)


class StorageTransferRequest(BaseModel):
    sources: List[str] = Field(default_factory=list)
    dest_dir: str = ""


class JobImportStorageRequest(BaseModel):
    paths: List[str] = Field(default_factory=list)
    dest_dir: str = ""


class OpenClawClaimRequest(BaseModel):
    use_admin_llm: bool = True
    llm_provider: str = Field(default="openai", max_length=64)
    llm_base_url: str = Field(default="", max_length=255)
    llm_model: str = Field(default="", max_length=128)
    llm_api_key: str = Field(default="", max_length=512)


class OpenClawConfigRequest(BaseModel):
    use_admin_llm: Optional[bool] = None
    llm_provider: Optional[str] = Field(default=None, max_length=64)
    llm_base_url: Optional[str] = Field(default=None, max_length=255)
    llm_model: Optional[str] = Field(default=None, max_length=128)
    llm_api_key: Optional[str] = Field(default=None, max_length=512)
    avatar: Optional[str] = Field(default=None, max_length=260000)


class OpenClawPoolModelRequest(BaseModel):
    id: Optional[str] = Field(default=None, pattern=r"^[0-9a-f]{16}$")
    model: str = Field(min_length=1, max_length=128)
    use_default_connection: bool = True
    provider: str = Field(default="openai", max_length=64)
    base_url: str = Field(default="", max_length=255)
    api_key: Optional[SecretStr] = None


class OpenClawAdminSettingsRequest(BaseModel):
    image: Optional[str] = Field(default=None, max_length=255)
    memory_limit_mb: Optional[int] = Field(default=None, ge=256, le=16384)
    default_provider: Optional[str] = Field(default=None, max_length=64)
    default_base_url: Optional[str] = Field(default=None, max_length=255)
    default_model: Optional[str] = Field(default=None, max_length=128)
    default_api_key: Optional[SecretStr] = None
    pool_models: Optional[List[OpenClawPoolModelRequest]] = Field(default=None, max_length=7)


class OpenClawTestMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4096)


class OpenClawModelTestRequest(BaseModel):
    messages: List[OpenClawTestMessage] = Field(min_length=1, max_length=19)

    @model_validator(mode="after")
    def validate_dialogue(self) -> OpenClawModelTestRequest:
        if len(self.messages) % 2 == 0 or any(
            message.role != ("assistant" if index % 2 else "user") or not message.content.strip()
            for index, message in enumerate(self.messages)
        ):
            raise ValueError("对话必须从用户消息开始并以用户消息结束")
        return self


class ExternalAssistantTokenRequest(BaseModel):
    expires_days: int = Field(default=30, ge=0, le=365)


class PushLossRequest(BaseModel):
    step: Optional[float] = None
    epoch: Optional[float] = None
    train_loss: Optional[float] = None
    val_loss: Optional[float] = None
    reset: bool = False
