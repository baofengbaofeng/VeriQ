"""模型服务调用前校验规范化端点与部署允许清单，拒绝时向调用方返回统一业务错误并避免暴露原始地址中的敏感信息。"""

from ..service import Problem
from ..settings import Settings
from ..provider_url import endpoint_key, public_provider_config as public_provider_config


def endpoint_allowed(settings: Settings, base_url: object) -> bool:
    """比较候选端点与当前部署授权的完整目标，开发环境的明文连接还必须使用明确列出的本机名或回环地址。"""
    development = settings.environment == "development"
    candidate = endpoint_key(base_url, development)
    return candidate is not None and any(
        endpoint_key(allowed, development) == candidate for allowed in settings.ai_allowed_base_urls
    )


def require_endpoint(settings: Settings, base_url: object) -> None:
    """将非法地址和未登记目标映射为同一拒绝结果，错误正文不会包含用户提交的地址、凭据或查询参数。"""
    if not endpoint_allowed(settings, base_url):
        raise Problem(422, "AI_ENDPOINT_FORBIDDEN", "Model provider endpoint is not authorized")
