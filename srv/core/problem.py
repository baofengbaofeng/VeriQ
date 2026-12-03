"""定义保留稳定错误码及状态的业务异常，供协议适配层映射。"""


class Problem(Exception):
    """控制面可映射的 HTTP 问题对象：携带 status、code、message，由处理器转为稳定错误响应体。"""

    def __init__(self, status: int, code: str, message: str):
        """保存 HTTP 状态、稳定错误码与面向客户端的说明消息，供处理器直接序列化输出。"""
        self.status, self.code, self.message = status, code, message
