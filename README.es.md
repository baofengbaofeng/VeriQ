<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/verifyquality-logo-dark.svg">
    <img src="assets/branding/verifyquality-logo-light.svg" alt="VerifyQuality" width="320">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh.md">简体中文</a> · <a href="README.jp.md">日本語</a> · <a href="README.pt.md">Português</a> · <strong><a href="README.es.md">Español</a></strong>
</p>

# VeriQ

VeriQ es una plataforma de pruebas de humo y de regresión para aplicaciones web. El equipo puede seguir un requisito hasta el caso de prueba publicado y ejecutarlo manualmente o en Chromium. Si algo falla, el informe muestra las versiones utilizadas y las evidencias de cada paso.

**Estado del proyecto** · El proyecto está en desarrollo activo. La consola web y la aplicación de escritorio están disponibles en inglés y chino simplificado.

## Panel de calidad

Las dos capturas muestran el mismo espacio de trabajo con datos de ejemplo y la interfaz en inglés. Selecciona una imagen para ampliarla.

| Tema claro | Tema oscuro |
| :---: | :---: |
| [![Panel en tema claro con la evolución de las ejecuciones durante 30 días y el desglose de automatización, pruebas manuales, defectos y requisitos](assets/screenshots/dashboard-en-light.svg)](assets/screenshots/dashboard-en-light.svg) | [![Panel en tema oscuro con el mismo período de 30 días y los mismos indicadores](assets/screenshots/dashboard-en-dark.svg)](assets/screenshots/dashboard-en-dark.svg) |

En este ejemplo, 132 de los 150 documentos de requisitos tienen casos de prueba vinculados a su última revisión. El **88 %** representa esa cobertura. La tarjeta **Automated runs** muestra que 1452 de las 1695 ejecuciones fueron satisfactorias.

## Módulos y funciones

| Módulo | Qué puedes hacer |
| --- | --- |
| Cuentas y espacios de trabajo | Invita a miembros del equipo, asigna permisos por espacio de trabajo y revoca sesiones. Gestiona las credenciales de la aplicación que se prueba por separado de las cuentas del equipo. |
| Requisitos | Importa archivos Markdown, Excel, Word o XMind. Revisa el texto extraído y vincula un fragmento de una revisión concreta a la versión publicada de un caso de prueba. |
| Diseño de pruebas | Identifica elementos mediante ID estables, roles de accesibilidad o localizadores. Combina flujos y aserciones reutilizables en casos y agrúpalos en conjuntos de pruebas. |
| Datos y entornos | Prepara conjuntos de datos, tablas temporales y rutinas de preparación y limpieza. Configura los roles de negocio y las referencias a credenciales del entorno de pruebas. |
| Validación y publicación | Comprueba las dependencias y compila los borradores con un motor autorizado. Publica versiones inmutables una vez superada la validación. |
| Planes y dispositivos | Selecciona un plan y un dispositivo autorizado, local o en la nube. Supervisa la cola, los intentos y la limpieza. Vuelve a ejecutar el plan con las entradas originales tras una nueva comprobación de permisos. |
| Pruebas manuales | Asigna casos y registra observaciones y resultados paso a paso. Consulta el resultado manual y las evidencias del navegador para la misma versión del caso. |
| Defectos y repetición de pruebas | Registra un defecto a partir de una ejecución fallida, adjunta evidencias, sigue la corrección y vincula la nueva prueba al fallo original. |
| Informes y diagnóstico | Examina diferencias entre valores esperados y observados, capturas de pantalla y trazas de Playwright. Relaciona las solicitudes con registros, fragmentos de código y consultas de solo lectura a bases de datos según tus permisos. |
| Panel de calidad | Compara las tendencias de ejecución, los resultados manuales, el estado de los defectos y la cobertura de las últimas revisiones de requisitos en el período elegido. |
| Asistencia con IA | Pide al agente de pruebas que redacte casos o investigue fallos. Revisa los cambios propuestos antes de confirmarlos. Configura el acceso a modelos y los presupuestos, y consulta el consumo y el historial de llamadas. |
| Escritorio e integraciones | Graba acciones del navegador, consulta informes locales y diagnostica dispositivos. Ejecuta tareas autorizadas por CLI o MCP. Los planificadores de tareas externos y los sistemas de CI pueden iniciar planes y obtener el dictamen del control de calidad y los resultados en formato JUnit. |
| Notificaciones y auditoría | Filtra la bandeja de entrada, abre los registros relacionados y revisa la actividad del espacio de trabajo o del sistema. Elige idioma, tema y zona horaria. |

## Arquitectura y tecnologías

En una prueba de regresión del proceso de compra, el servicio de control fija las versiones publicadas del caso, los datos y el entorno. El Runtime recibe la tarea con una concesión temporal y controla Chromium para operar en la tienda. El informe vincula cada paso con las entradas utilizadas. Al repetir la prueba con autorización, se crea un registro independiente y se conservan las evidencias originales.

| Código | Tecnologías principales | Responsabilidad |
| --- | --- | --- |
| [`srv/`](srv/pyproject.toml) | Python 3.12 · Django 5.2 · Django REST Framework · Uvicorn | Ofrecer la API ASGI, comprobar permisos y guardar los datos mediante el ORM de Django. |
| [`web/`](web/package.json) · [`ui`](packages/ui/) | TypeScript 5.9 · React 18 · Vite 6 · React Router 7 · TanStack Query & Table · Radix UI · Recharts | Implementar la consola web, los editores de recursos, los informes y los controles compartidos. |
| [`desktop/`](desktop/package.json) | Electron 45 · React · assistant-ui · SQLite | Abrir la conversación con el Agent tras la autenticación OAuth en el navegador. El proceso principal controla la grabación, el acceso a dispositivos y el diagnóstico local mediante IPC restringida. |
| [`runtime/`](runtime/package.json) · [`compiler`](packages/compiler/) · [`runner-sdk`](packages/runner-sdk/) | Node.js 24 · Playwright 1.65 · Chromium | Compilar y ejecutar pruebas con herramientas de versiones fijas independientes de Electron. |
| [`contracts`](packages/contracts/) · [OpenAPI](packages/contracts/openapi/platform.yaml) | JSON Schema · Pydantic · jsonschema · Ajv | Validar solicitudes, definiciones de recursos y mensajes de ejecución en Python y TypeScript. |
| [`ai`](srv/ai/) · [`agent`](srv/agent/) · [`mcp_api`](srv/mcp_api/) | OpenAI SDK · Anthropic SDK · MCP · SSE | Transmitir respuestas de forma progresiva, autorizar herramientas y registrar el consumo de los modelos en el servidor. |
| [`deploy/`](deploy/) · [`build.sh`](build.sh) | MySQL 8.4 LTS · S3 · Hatchling · systemd | Guardar los datos y las colas en MySQL. La arquitectura de producción prevé almacenamiento S3 compartido para los artefactos. Para una evaluación local se puede usar un directorio de archivos. |

La aplicación usa Tailwind CSS 3. La [galería de componentes](web/vendor/README.md) también usa Tailwind CSS 4 para compilar ejemplos aislados. Los controles existentes de VeriQ tienen prioridad. Los nuevos controles de TailAdmin se destinan al navegador y los nuevos componentes de assistant-ui al modo Agent de escritorio.

<a id="quickstart"></a>

## Iniciar la consola web en local

Usa un intérprete de comandos POSIX desde la raíz del repositorio. Prepara Python 3.12, uv, Node.js 24, pnpm 11.25.0 y MySQL 8.4. Crea una **base de datos de desarrollo** vacía con InnoDB y `utf8mb4`, concede al usuario permisos de migración e instala las cabeceras del cliente nativo que necesita `mysqlclient`.

### 1. Instala las versiones fijadas de las dependencias

```sh
pnpm install --frozen-lockfile
uv sync --project srv --frozen --all-groups
```

### 2. Inicializa una instancia nueva

Ejecuta este paso una sola vez. Cuando se solicite, introduce la URL de conexión con el formato `mysql://USER:PASSWORD@HOST:3306/DATABASE`. La entrada se mantiene oculta. El comando aplica las migraciones y guarda la configuración y el secreto de un solo uso fuera del repositorio.

```sh
veriq_dir="${XDG_DATA_HOME:-$HOME/.local/share}/veriq-dev"
install -d -m 0700 "$veriq_dir" "$veriq_dir/artifacts"
VERIQ_ARTIFACT_DIRECTORY="$veriq_dir/artifacts" \
  uv run --project srv --frozen --no-sync veriq_server \
  --config "$veriq_dir/veriq.json" \
  --public-url http://127.0.0.1:5173 --environment development init
```

### 3. Inicia la API y la consola web

En la misma terminal, inicia la API en `127.0.0.1:8888`.

```sh
uv run --project srv --frozen --no-sync veriq_server --config "$veriq_dir/veriq.json" serve
```

Abre una segunda terminal en la raíz del repositorio e inicia Vite.

```sh
pnpm --filter @veriq/web dev
```

Abre la [configuración inicial](http://127.0.0.1:5173/setup) y usa el secreto de `$veriq_dir/veriq.installation-secret` para crear la primera cuenta de administración. Protege la configuración y las claves. En los siguientes arranques, vuelve a definir `veriq_dir`, inicia los dos servicios y [accede a la consola](http://127.0.0.1:5173/login). La [galería de componentes](http://127.0.0.1:5173/component-preview) está disponible sin iniciar sesión.

Publicar recursos requiere un proceso de compilación configurado y un motor autorizado. Las pruebas automatizadas también requieren un Runtime registrado con acceso al servicio de control y a la aplicación que se prueba. Las herramientas de escritorio pueden abrirse sin conexión. Mantén la conexión durante las pruebas.

Para probar el flujo completo, sigue la [guía del espacio de trabajo de ejemplo](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/示例工作区导入与执行入门指南.md) con la [aplicación de demostración](fixtures/demo-app/). La importación crea los recursos y el plan. Inicia la ejecución cuando el dispositivo esté listo.

## Comprobaciones de desarrollo

```sh
pnpm check
pnpm test
pnpm --filter @veriq/web check
pnpm --filter @veriq/web test:unit
```

Estos comandos comprueban el espacio de trabajo, ejecutan las pruebas de contratos, compilador, Runner SDK y Runtime, e incluyen las comprobaciones y pruebas unitarias de la aplicación web. Las pruebas de navegador requieren un navegador compatible con la versión fijada de Playwright. Las [pruebas del servidor](srv/tests/), las [pruebas de extremo a extremo de navegador y escritorio](tests/e2e/) y la validación de la instalación nativa se ejecutan por separado.

## Guías y licencia

[Guías del navegador](guides/browser/) · [Guías de escritorio](guides/desktop/) · [Cliente de CI](scripts/veriq_ci.py) · [Guía de colaboración](AGENTS.md)

La [base de conocimiento](https://github.com/baofengbaofeng/VeriQ-Knowledge) requiere acceso independiente e incluye guías de [desarrollo local](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/本地开发环境与项目验证指南.md), [despliegue del servidor](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/部署发布与运维恢复/服务端发行构建与安装手册.md) y [programación externa e integración continua](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/对外接口与集成契约/外部调度与持续集成接入规范.md).

VeriQ se distribuye bajo la licencia [AGPL-3.0-only](LICENSE). Consulta los [avisos de terceros](THIRD_PARTY_NOTICES.md) para las dependencias incluidas.
