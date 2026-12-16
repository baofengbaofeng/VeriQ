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

Acompanhe um requisito até a revisão aprovada, o plano, a execução no Chromium e as evidências. Use o console web para colaborar, o Tauri para gravar e diagnosticar e a CLI para automatizar.

**Versão candidata de desenvolvimento. A publicação está bloqueada.** [Verificação de compilação](.github/workflows/rust-control.yml) · [RustSec](.github/workflows/rust-audit.yml)

![VeriQ](assets/screenshots/dashboard-en-light.svg)

## Quickstart

### Servidor Linux x64 a partir de uma cópia confiável

Use Bash, Node.js 24, OpenSSL 3 e um banco MySQL 8.4 exclusivo e vazio. Indique caminhos absolutos em SERVER_ARCHIVE e TRUSTED_PUBLIC_KEY. Mantenha .sig e .sha256 junto ao pacote. Forneça as variáveis pelo gerenciador de segredos e preserve a chave de ativos ao reiniciar.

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

Instale em uma pasta nova. Em outro terminal confira o estado, entre, registre um dispositivo e execute um caso publicado. Pare com Ctrl+C. Ao reiniciar omita --init.

```bash
curl -fsS http://127.0.0.1:3000/ready
```

### Compilar do código

Linux x64 · Rust 1.93.1 · Node.js 24 · pnpm 11.25.0 · [CI](.github/workflows/rust-candidates.yml) · Ed25519 PEM

```bash
distribution/build-linux.sh server "$PWD/packages-out" "$SIGNING_KEY_FILE"
```

| Plataforma | Cobertura |
|---|---|
| Ubuntu 24.04 x64 · Server / Runtime / CLI / Desktop | Testes do candidato Linux |
| Windows 11 x64 · macOS 15+ Intel / Apple Silicon | Somente CI nativa. Validação física pendente |
| Linux ARM64 | Extensão pendente |

Leia o guia antes de ativar o cluster ou aumentar a concorrência.

[Web](guides/browser/catalog.json) · [Desktop](guides/desktop/catalog.json) · [OpenAPI](contracts/openapi/v1/openapi.yaml) · [VeriQ-Knowledge](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev) · [AGPL-3.0-only](LICENSE) · [Licenses](THIRD_PARTY_NOTICES.md)
