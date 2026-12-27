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

Sigue un requisito hasta la revisión aprobada, el plan, la ejecución en Chromium y sus evidencias. Usa la consola web para colaborar, Tauri para grabar y diagnosticar y la CLI para automatizar.

**Versión candidata de desarrollo. La publicación está bloqueada.** [Validación de compilación](.github/workflows/rust-control.yml) · [RustSec](.github/workflows/rust-audit.yml)

![VeriQ](assets/screenshots/dashboard-en-light.svg)

## Quickstart

### Servidor Linux x64 desde una copia de confianza

Usa Bash, Node.js 24, OpenSSL 3 y una base MySQL 8.4 dedicada y vacía. Usa rutas absolutas para SERVER_ARCHIVE y TRUSTED_PUBLIC_KEY. Conserva .sig y .sha256 junto al paquete. Inyecta estas variables desde el gestor de secretos y conserva la clave de activos entre reinicios.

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

Instala en una carpeta nueva. En otra terminal comprueba el estado, inicia sesión, registra un dispositivo y ejecuta un caso publicado. Para detener, pulsa Ctrl+C. Al reiniciar omite --init.

```bash
curl -fsS http://127.0.0.1:3000/ready
```

En una instalación nueva, configura SMTP y OAuth en la sección de configuración en tiempo de ejecución. Para [actualizar](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/升级回退/README.md), proporciona al proceso de mantenimiento los valores anteriores y las credenciales referenciadas antes de ejecutar la migración 0057. Los servicios solo leen estos ajustes de la base de datos.

### Contenedores Linux

Ejecuta `VERIQ_CENTOS_SERVER=1 distribution/build-linux.sh server "$OUT" "$SIGNING_KEY_FILE"` en el equipo Linux x64 de compilación. Docker compila los servicios para glibc 2.28 y el equipo anfitrión firma el resultado.

Usa como contexto la versión de Server para Linux x64 ya verificada y descomprimida. Guarda las credenciales, los datos y los archivos de firma fuera de ese directorio. Las imágenes usan [CentOS Linux 8.4.2105](https://vault.centos.org/8.4.2105/), cuyo [soporte ha terminado](https://www.centos.org/centos-linux-eol/). Evalúa el riesgo antes del despliegue.

```bash
cd "$VERIQ_ROOT"
docker build --platform linux/amd64 -f deploy/cluster/Dockerfile --target server -t veriq-server:local .
```

Prepara MySQL por separado y ejecuta la migración una vez con la cuenta de mantenimiento. La cuenta de ejecución necesita `SHOW VIEW` para verificar la vista de autorización, además de los permisos sobre los datos. Restringe el acceso a `server.env` junto al archivo Compose elegido. En un solo equipo usa un directorio privado `VERIQ_DATA` con permiso de escritura. En un clúster usa S3 con control de versiones. Inicia los cuatro servicios tras la inicialización.

Para el clúster, exporta `VERIQ_REPOSITORY_MOUNT` con la ruta absoluta del volumen Git compartido privado en el anfitrión y `VERIQ_REPOSITORY_VOLUME_ID` con su UUID canónico en minúsculas, distinto de cero. Comprueba el montaje, asigna el directorio al UID 65534 con modo `0700` y guarda el mismo UUID en `.veriq-volume`. Antes de permitir escrituras, comprueba que todos los nodos API y Worker ven el mismo contenido y comparten bloqueos exclusivos. Nunca recrees el marcador en un punto de montaje vacío.

Mantén las imágenes candidatas aisladas. Antes del despliegue, el responsable de mantenimiento y el de publicación deben firmar el mismo registro según el [procedimiento de aprobación](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/dev/部署发布与运维恢复/平台发行/README.md). Asigna a `VERIQ_SERVER_IMAGE` el resumen aprobado del registro e inicia con `node deploy/centos/images.mjs compose cluster` o `deploy/standalone/start.sh --compose`. Si falta la aprobación o ha caducado, el inicio se bloquea. El ejecutor gestionado y el de habilidades verifican sus propias aprobaciones antes de cada inicio.

### Compilar desde el código

Linux x64 · Rust 1.93.1 · Node.js 24 · pnpm 11.25.0 · [CI](.github/workflows/rust-candidates.yml) · Ed25519 PEM

```bash
distribution/build-linux.sh server "$PWD/packages-out" "$SIGNING_KEY_FILE"
```

| Destino | Alcance |
|---|---|
| Ubuntu 24.04 x64 · Server / Runtime / CLI / Desktop | Pruebas de candidato Linux |
| Windows 11 x64 · macOS 15+ Intel / Apple Silicon | Solo CI nativa. Falta verificar en equipos reales |
| Linux ARM64 | Ampliación pendiente |

Consulta la guía antes de activar un clúster o aumentar la concurrencia.

[Web](guides/browser/catalog.json) · [Desktop](guides/desktop/catalog.json) · [OpenAPI](contracts/openapi/v1/openapi.yaml) · [VeriQ-Knowledge](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev) · [AGPL-3.0-only](LICENSE) · [Licenses](THIRD_PARTY_NOTICES.md)
