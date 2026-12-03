"""解析 Runtime 证明所需的设备凭据、租约令牌和围栏编号。"""

from dataclasses import dataclass, field

from srv.core.problem import Problem


@dataclass(frozen=True)
class CredentialProofTransport:
    """Attempt 凭据证明传输层：捆绑 Bearer、租约令牌与 fencing 令牌供设备侧解析入口校验；repr 隐藏敏感令牌字段，
    降低日志意外泄露。CredentialProofTransport

    触及凭证材料：管理面不得回传明文，日志与审计只能保留摘要或引用标识。
    """

    authorization: str = field(repr=False)
    lease_token: str = field(repr=False)
    fencing_token: int

    @classmethod
    def parse(
        cls, authorization: str, lease_token: str, fencing_token: str
    ) -> "CredentialProofTransport":
        """解析并边界校验 Authorization、租约与 fencing 字符串，非法输入映射 400/403；fencing 必须是有界正十进制，
        拒绝科学计数法。parse 触及凭证材料：管理面不得回传明文，

        日志与审计只能保留摘要或引用标识。
        """
        if not authorization or not lease_token or not fencing_token:
            raise Problem(
                403, "ATTEMPT_PROOF_REQUIRED", "Device authorization, lease and fence are required"
            )
        if (
            not authorization.startswith("Bearer ")
            or not authorization[7:]
            or len(authorization) > 4096
            or len(lease_token) > 4096
            or len(fencing_token) > 16
            or not fencing_token.isascii()
            or not fencing_token.isdecimal()
            or not 1 <= int(fencing_token) <= 9007199254740991
        ):
            raise Problem(400, "INVALID_ATTEMPT_PROOF", "Attempt proof transport is invalid")
        return cls(authorization, lease_token, int(fencing_token))
