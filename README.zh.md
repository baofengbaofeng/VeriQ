<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/verifyquality-logo-dark.svg">
    <img src="assets/branding/verifyquality-logo-light.svg" alt="VerifyQuality" width="320">
  </picture>
</p>

<p align="center">
  <strong><a href="README.md">English</a></strong> · <a href="README.zh.md">简体中文</a> · <a href="README.jp.md">日本語</a> · <a href="README.pt.md">Português</a> · <a href="README.es.md">Español</a>
</p>

# VeriQ

从需求追踪到评审通过的用例版本、计划、Chromium 执行和报告证据。团队在 Web 管理台协作，桌面工作台负责录制和本机诊断，自动化接入使用独立 CLI。

**开发候选版，正式发布仍被阻断。** [构建检查](.github/workflows/rust-control.yml) · [RustSec](.github/workflows/rust-audit.yml)

![VeriQ](assets/screenshots/dashboard-zh-light.svg)

## Quickstart

### 从可信源码目录安装 Linux x64 服务

准备 Bash、Node.js 24、OpenSSL 3 和独立的 MySQL 8.4 空库。SERVER_ARCHIVE 与 TRUSTED_PUBLIC_KEY 指向绝对路径，同名 .sig 和 .sha256 放在包旁。通过密钥管理器提供下列环境变量，重启和恢复时保留同一资产密钥。

```bash
umask 077
export VERIQ_ROOT="$PWD/installation/current"
export VERIQ_STORE="$PWD/state/artifacts"
export VERIQ_ORIGIN=http://127.0.0.1:3000 VERIQ_LISTEN=127.0.0.1:3000
: "${VERIQ_DATABASE_URL:?}" "${VERIQ_MAINTENANCE_URL:?}" "${VERIQ_ASSET_KEY:?}"
: "${VERIQ_ADMIN_EMAIL:?}" "${VERIQ_ADMIN_PASSWORD:?}"
mkdir -p "$VERIQ_STORE"
./deploy/standalone/install.sh "$SERVER_ARCHIVE" "$TRUSTED_PUBLIC_KEY" "$PWD/installation"
"$VERIQ_ROOT/deploy/standalone/start.sh" --init
```

在全新安装目录首次执行。在另一个终端检查就绪状态，登录、登记设备并运行已发布的用例。用 Ctrl+C 停止，再次启动时省略 --init。

```bash
curl -fsS http://127.0.0.1:3000/ready
```

全新安装时，SMTP 和 OAuth 均为未配置，请在「运行配置」中设置。已有环境请按[升级步骤](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/升级回退/README.md)在执行 0057 前向维护进程提供原配置和引用的凭据。升级后两项配置只从数据库读取。

### Linux 容器

在 Linux x64 构建机上执行 `VERIQ_CENTOS_SERVER=1 distribution/build-linux.sh server "$OUT" "$SIGNING_KEY_FILE"`。Docker 内按 glibc 2.28 编译服务端程序，签名仍由宿主机完成。

在已验签并解压的 Linux x64 Server 目录构建。凭据、运行数据和签名文件放在目录外。容器采用 [CentOS Linux 8.4.2105](https://vault.centos.org/8.4.2105/)，该版本[已结束维护](https://www.centos.org/centos-linux-eol/)，部署前需评估风险。

```bash
cd "$VERIQ_ROOT"
docker build --platform linux/amd64 -f deploy/cluster/Dockerfile --target server -t veriq-server:local .
```

将 `VERIQ_SERVER_IMAGE` 设为审批过的仓库镜像摘要。单独准备 MySQL，由维护账号执行一次迁移。运行账号除业务读写外还需 `SHOW VIEW` 以核对授权视图。在选定的 Compose 文件旁私下配置 `server.env`。单机提供私有可写的 `VERIQ_DATA` 目录，集群使用开启版本控制的 S3。初始化完成后再启动四个角色。

集群 Compose 还需导出 `VERIQ_REPOSITORY_MOUNT`，指向宿主机上私有 Git 共享卷的绝对路径。将 `VERIQ_REPOSITORY_VOLUME_ID` 设为该卷的小写标准非零 UUID。确认挂载后，由管理员将目录权限设为 `0700`，属主为 UID 65534，并把同一 UUID 写入目录的 `.veriq-volume` 文件。开放写入前确认所有 API 和 Worker 能看到相同内容并共享排他文件锁。挂载丢失时禁止在空目录补写标识。

上述构建只生成隔离的候选镜像。上线前按[镜像审批流程](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/平台发行/README.md)由维护方和发布方分别签署同一清单。将 `VERIQ_SERVER_IMAGE` 设为获批的仓库摘要，使用 `node deploy/centos/images.mjs compose cluster` 或 `deploy/standalone/start.sh --compose` 启动。缺少许可或许可过期会拒绝启动。托管执行器与技能运行器每次启动前分别验签。

### 从源码构建

Linux x64 · Rust 1.93.1 · Node.js 24 · pnpm 11.25.0 · [CI](.github/workflows/rust-candidates.yml) · Ed25519 PEM

```bash
distribution/build-linux.sh server "$PWD/packages-out" "$SIGNING_KEY_FILE"
```

| 目标平台 | 验证范围与限制 |
|---|---|
| Ubuntu 24.04 x64 · Server / Runtime / CLI / Desktop | Linux 候选测试 |
| Windows 11 x64 · macOS 15+ Intel / Apple Silicon | 仅原生 CI，真机待验 |
| Linux ARM64 | 扩展待验 |

启用集群或将并发上调到 1 以上前请先核对运维手册。

[Web](guides/browser/catalog.json) · [Desktop](guides/desktop/catalog.json) · [OpenAPI](contracts/openapi/v1/openapi.yaml) · [VeriQ-Knowledge](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev) · [AGPL-3.0-only](LICENSE) · [Licenses](THIRD_PARTY_NOTICES.md)
