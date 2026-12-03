"""验证安装包静态库存并限制公开文件和 SPA 路由。"""

from dataclasses import dataclass
import hashlib
from importlib import resources
import json
import mimetypes
from pathlib import Path, PurePosixPath
import re
from typing import Any

from jsonschema import ValidationError

from srv import __version__
from srv.config.settings import Settings
from srv.core.validation import validate_api

# 这些路径逐项对应 main.tsx 的实际页面，不把客户端的星号错误页解释为任意服务器深链接许可；新增前端路由时必须同步本表与真
# 实 HTTP 刷新测试。查询字符串由 HTTP 层分离，因此报告筛选和邀请参数无需扩大路径匹配范围。
# 目录后缀、任意扩展名及页面子路径不自动取得 SPA 入口资格。
SPA_PATHS = (
    "/",
    "/setup",
    "/login",
    "/reset",
    "/reset/confirm",
    "/account",
    "/admin/users",
    "/workspaces",
    "/runtimes",
    "/resources",
    "/resources/element-catalogs",
    "/resources/datasets",
    "/resources/fixtures",
    "/resources/assertion",
    "/resources/environments",
    "/resources/flows",
    "/resources/cases",
    "/resources/suites",
    "/ai",
    "/agent",
    "/reports",
    "/notifications",
    "/integrations/mcp/review",
    "/execution-plans",
    "/invitations/accept",
)
# 详情入口仅匹配单个标准 UUID 段，不让任意子路径继承列表页资格，也不把请求路径传给文件处理器。
SPA_RESOURCE_DETAIL_PATTERN = (
    r"/resources/(?:element-catalogs|datasets|fixtures|assertion|environments|flows|cases|suites)"
    r"/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
)


@dataclass(frozen=True)
class PublishedSite:
    """已验证的安装包描述将根目录、公开文件和构建身份传给静态处理器。

    root 始终来自 Python 安装包而非工作目录或制品目录。public_files 只含清单产物与固定入口，排除内部发布元数据。
    build_info 已通过既有公开 DTO 校验，不包含运行时配置。描述在启动期间创建，
    处理请求时不扩大文件集合。固定根目录使当前工作目录变化不会改变静态来源。public_files 使用相对路径，
    不能携带制品存储的绝对地址。frozenset 阻止处理器意外追加临时生成文件。完整库存中的隐藏文件只参与校验，
    不进入该集合。元数据保留清单精确字节身份，不在响应时重新生成。本对象不保存数据库、会话、凭证或可写存储句柄。
    """

    root: Path
    public_files: frozenset[str]
    build_info: dict[str, Any]
    public_digests: dict[str, str]


def _published_file(root: Path, relative: str) -> Path:
    """检查发布路径的原始组成并拒绝任何符号链接组件，点段、反斜杠和剩余转义不得在下游变成另一条路径；
    启动与每次文件请求复用此检查以封闭两阶段解释差异。

    不调用 resolve 后再授权，因为那会丢失符号链接与原始点段信息。根目录父级也检查链接，防止整个安装包资源目录被重定向。
    只接受普通文件，目录与设备不能成为清单可服务对象。相对路径按 POSIX 分隔符逐段检查，
    拒绝首尾或重复斜杠。点段必须在 Path 归一化之前拒绝，否则会失去原始意图。百分号不能留给其它层继续解码。
    冒号排除平台驱动器与替代数据流式路径表达。查询和片段应属于 URL 元数据，不能混进库存文件名。检查所有父路径，
    不允许包资源根本身成为目录链接。普通文件存在性同时排除设备、套接字及目录入口。
    """
    parts = relative.split("/")
    if not relative or any(part in {"", ".", ".."} for part in parts):
        raise ValueError("Invalid published path")
    if any(character in relative for character in ("\\", "%", "\x00", "?", "#", ":")):
        raise ValueError("Invalid published path")
    target = root.joinpath(*parts)
    if any(path.is_symlink() for path in (target, *target.parents)) or not target.is_file():
        raise ValueError("Published file is missing or linked")
    return target


def load_published_site(settings: Settings) -> PublishedSite | None:
    """正式模式在应用装配前加载安装包静态清单并验证入口、依赖文件及构建身份，缺失或非法内容统一给出可操作的英文启动错误
    ；开发模式完全不要求发行资源存在。

    完整库存哈希绑定原始字节，不重新序列化 JSON 改变发布身份。构建版本必须等于服务包版本，避免前后端混装仍报告成功。
    库存逐项验证哈希和长度，Vite 模块图额外验证入口与导入引用。只对生产执行预检，editable
    开发安装不依赖前端资源。库存 schemaVersion 精确固定为 1.0，未知版本不会被猜测兼容。每个库存项限定 path、sha256、
    sizeBytes 三个字段。所有文件验证后才构造发布描述，失败不会留下部分白名单。
    目录扫描用于核对闭包，不能代替发布输入授权。模块图输出与动态导入必须都能在完整库存中找到。构建信息中的额外字段由现有
    DTO 拒绝。统一外层错误保留原始 cause，但不包含配置值。这些检查验证安装文件一致性，不替代发行签名或
    CI commit 证明。
    """
    if settings.environment == "development":
        return None
    try:
        root = Path(str(resources.files("srv").joinpath("static", "dist")))
        raw = _published_file(root, "static-manifest.json").read_bytes()
        inventory = json.loads(raw)
        info = json.loads(_published_file(root, "build-info.json").read_bytes())
        validate_api("BuildInfoDTO", info)
        if (
            info["version"] != __version__
            or info["staticManifestHash"] != hashlib.sha256(raw).hexdigest()
        ):
            raise ValueError("Build identity does not match package")
        if (
            not isinstance(inventory, dict)
            or set(inventory) != {"schemaVersion", "files"}
            or inventory["schemaVersion"] != "1.0"
            or not isinstance(inventory["files"], list)
        ):
            raise ValueError("Invalid static inventory")
        published: dict[str, str] = {}
        # 完整库存覆盖 Vite 未引用的复制公开文件和 worker，逐项核对精确字节哈希及长度；禁止重复记录或附加字段，
        # 避免不同发布工具对同一清单产生不同解释。两个身份元数据文件不列入自身库存，
        # 从而消除清单哈希与构建信息之间的循环依赖。bool 不是合法长度，即使 Python 的整数子类关系会让普通 isinstance
        # 判断接受它。
        for entry in inventory["files"]:
            if not isinstance(entry, dict) or set(entry) != {"path", "sha256", "sizeBytes"}:
                raise ValueError("Invalid static inventory entry")
            relative, digest, size = entry["path"], entry["sha256"], entry["sizeBytes"]
            if (
                not isinstance(relative, str)
                or relative in published
                or relative in {"static-manifest.json", "build-info.json"}
            ):
                raise ValueError("Invalid or duplicate static inventory path")
            if (
                not isinstance(digest, str)
                or not re.fullmatch(r"[0-9a-f]{64}", digest)
                or type(size) is not int
                or size < 0
            ):
                raise ValueError("Invalid static inventory digest or size")
            content = _published_file(root, relative).read_bytes()
            if len(content) != size or hashlib.sha256(content).hexdigest() != digest:
                raise ValueError("Static inventory content mismatch")
            published[relative] = digest
        if not {"index.html", ".vite/manifest.json"} <= published.keys():
            raise ValueError("Required static inventory entry is missing")
        # 扫描安装目录只能验证已发布文件集合，不能把扫描结果自动添加进公开白名单；旧 hash 资源和未列 worker
        # 都说明发行目录不完整清理，应在启动前拒绝。每个组件的符号链接由同一文件路径检查拒绝，扫描时额外拒绝链接目录。
        # 两个内部元数据文件是唯一允许不列在库存中的普通文件。
        actual = set()
        for candidate in root.rglob("*"):
            if candidate.is_symlink():
                raise ValueError("Linked static package entry")
            if candidate.is_file():
                actual.add(candidate.relative_to(root).as_posix())
        if actual != published.keys() | {"static-manifest.json", "build-info.json"}:
            raise ValueError("Unlisted static package file")
        manifest = json.loads(_published_file(root, ".vite/manifest.json").read_bytes())
        if (
            not isinstance(manifest, dict)
            or not isinstance(manifest.get("index.html"), dict)
            or manifest["index.html"].get("isEntry") is not True
        ):
            raise ValueError("Vite index entry is missing or invalid")
        # 模块图仍用于检查入口及导入闭包，但它不定义完整库存，避免遗漏复制公开文件；所有图中输出必须落在已经验证字节的文
        # 件集合中，不能只验证图的语法。懒加载引用指向清单键，CSS 与 assets 引用则直接指向输出路径。空图、
        # 缺少入口及悬空 chunk 都不能作为可启动的正式管理台。
        for entry in manifest.values():
            if (
                not isinstance(entry, dict)
                or not isinstance(entry.get("file"), str)
                or entry["file"] not in published
            ):
                raise ValueError("Invalid Vite entry")
            for field in ("css", "assets", "imports", "dynamicImports"):
                values = entry.get(field, [])
                if not isinstance(values, list) or any(
                    not isinstance(value, str) for value in values
                ):
                    raise ValueError("Invalid Vite references")
                allowed = manifest if field in {"imports", "dynamicImports"} else published
                if any(value not in allowed for value in values):
                    raise ValueError("Missing Vite reference")
        # 库存包括供诊断验证的隐藏构建文件，但它们不是公共 URL；除入口外不发布 HTML，原始报告与导入证据保持在受鉴权制品
        # API 的独立存储边界内。运行时白名单从完整库存过滤得出，不根据 MIME、请求 Accept
        # 或磁盘新文件扩权。metadata 始终由专用端点投影，不能通过静态 URL 读取原文件。
        public = {
            path
            for path in published
            if not any(part.startswith(".") for part in PurePosixPath(path).parts)
        }
        # 精确根入口是唯一允许的 HTML 文档，后缀比较忽略大小写并覆盖 XHTML。额外 MIME 别名使用
        # 标准库映射，不能让宿主机类型表把复制证据变成活动页面。压缩文件返回
        # gzip 或 octet-stream 类型，不把底层推测的 HTML MIME 误当成实际响应类型。标准 HTML 后缀仍显式拒绝，
        # 不依赖宿主机恰好登记了完整默认类型表。MIME
        # 比较先取分号前的媒体类型本体并去掉外层空白；charset 等参数及大小写不能把活动 HTML 文档伪装成其它类型。
        for path in public:
            if path == "index.html":
                continue
            mime_type, encoding = mimetypes.guess_type(path)
            if PurePosixPath(path).suffix.lower() in {
                ".html",
                ".htm",
                ".shtml",
                ".xhtml",
                ".xht",
            } or (
                encoding is None
                and (mime_type or "").partition(";")[0].strip().lower()
                in {"text/html", "application/xhtml+xml"}
            ):
                raise ValueError("Non-entry HTML in static inventory")
        return PublishedSite(
            root, frozenset(public), info, {path: published[path] for path in public}
        )
    except (OSError, ValueError, TypeError, ValidationError) as error:
        raise ValueError(
            "Production static package is incomplete or invalid; rebuild and reinstall the frontend-enabled VeriQ wheel"
        ) from error
