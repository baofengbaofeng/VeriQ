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

Em uma instalação nova, configure o SMTP e o OAuth na seção de configuração em tempo de execução. Ao [atualizar](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/升级回退/README.md), forneça ao processo de manutenção os valores anteriores e as credenciais referenciadas antes de executar a migração 0057. Os serviços leem essas configurações exclusivamente do banco de dados.

### Contêineres Linux

Execute `VERIQ_CENTOS_SERVER=1 distribution/build-linux.sh server "$OUT" "$SIGNING_KEY_FILE"` na máquina de compilação Linux x64. O Docker compila os serviços para glibc 2.28 e a assinatura é feita na máquina anfitriã.

Use como contexto o diretório do Server para Linux x64 já verificado e descompactado. Mantenha credenciais, dados e arquivos de assinatura fora dele. As imagens usam [CentOS Linux 8.4.2105](https://vault.centos.org/8.4.2105/), cujo [suporte terminou](https://www.centos.org/centos-linux-eol/). Avalie o risco antes da implantação.

```bash
cd "$VERIQ_ROOT"
docker build --platform linux/amd64 -f deploy/cluster/Dockerfile --target server -t veriq-server:local .
```

Prepare o MySQL separadamente e execute a migração uma vez com a conta de manutenção. Além das permissões sobre os dados, a conta de execução precisa de `SHOW VIEW` para verificar a visão de autorização. Restrinja o acesso ao arquivo `server.env` ao lado do arquivo Compose escolhido. Em uma única máquina, use um diretório privado `VERIQ_DATA` com permissão de gravação. Em um cluster, use S3 com controle de versões. Inicie os quatro serviços após a inicialização.

Para o cluster, exporte `VERIQ_REPOSITORY_MOUNT` com o caminho absoluto do volume Git compartilhado privado no host e `VERIQ_REPOSITORY_VOLUME_ID` com o UUID canônico em minúsculas e diferente de zero. Verifique a montagem, atribua o diretório ao UID 65534 com modo `0700` e grave o mesmo UUID em `.veriq-volume`. Antes de permitir gravações, confirme que todos os nós API e Worker veem o mesmo conteúdo e compartilham bloqueios exclusivos. Nunca recrie o marcador em um ponto de montagem vazio.

Mantenha as imagens candidatas isoladas. Antes da implantação, os responsáveis pela manutenção e pela publicação devem assinar o mesmo registro conforme o [procedimento de aprovação](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/平台发行/README.md). Defina `VERIQ_SERVER_IMAGE` com o digest aprovado do registro e inicie com `node deploy/centos/images.mjs compose cluster` ou `deploy/standalone/start.sh --compose`. A inicialização é bloqueada se a aprovação estiver ausente ou expirada. O executor gerenciado e o executor de habilidades verificam as próprias aprovações antes de cada inicialização.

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
