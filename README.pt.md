<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/verifyquality-logo-dark.svg">
    <img src="assets/branding/verifyquality-logo-light.svg" alt="VerifyQuality" width="320">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh.md">简体中文</a> · <a href="README.jp.md">日本語</a> · <strong><a href="README.pt.md">Português</a></strong> · <a href="README.es.md">Español</a>
</p>

# VeriQ

O VeriQ é uma plataforma de testes de fumaça e de regressão para aplicações web. A equipe pode partir de um requisito, localizar o caso de teste publicado e executá-lo manualmente ou no Chromium. Se houver uma falha, o relatório mostra as versões usadas e as evidências de cada etapa.

**Estado do projeto** · O desenvolvimento está em andamento. O console web e o aplicativo para desktop estão disponíveis em inglês e chinês simplificado.

## Painel de qualidade

As duas capturas mostram o mesmo espaço de trabalho com dados de exemplo e interface em inglês. Clique em uma imagem para ampliá-la.

| Tema claro | Tema escuro |
| :---: | :---: |
| [![Painel no tema claro com a evolução das execuções em 30 dias e indicadores de automação, testes manuais, defeitos e requisitos](assets/screenshots/dashboard-en-light.svg)](assets/screenshots/dashboard-en-light.svg) | [![Painel no tema escuro com a mesma série de 30 dias e os mesmos indicadores](assets/screenshots/dashboard-en-dark.svg)](assets/screenshots/dashboard-en-dark.svg) |

Neste exemplo, 132 dos 150 documentos de requisitos têm casos de teste vinculados à revisão mais recente. Os **88%** medem essa cobertura. Já o cartão **Automated runs** mostra que 1.452 das 1.695 execuções foram aprovadas.

## Módulos e funcionalidades

| Módulo | O que você pode fazer |
| --- | --- |
| Contas e espaços de trabalho | Convide colegas, atribua permissões por espaço de trabalho e revogue sessões. Gerencie as credenciais da aplicação testada separadamente das contas da equipe. |
| Requisitos | Importe Markdown, Excel, Word ou XMind. Revise o conteúdo extraído e vincule um trecho de uma revisão específica à versão publicada de um caso de teste. |
| Projeto de testes | Identifique elementos com IDs estáveis, funções de acessibilidade ou localizadores. Combine fluxos e asserções reutilizáveis em casos e agrupe os casos em suítes. |
| Dados e ambientes | Prepare conjuntos de dados, tabelas temporárias e rotinas de preparação e limpeza. Defina os perfis de negócio e as referências às credenciais do ambiente testado. |
| Validação e publicação | Verifique as dependências e compile rascunhos com um mecanismo aprovado. Publique versões imutáveis após a validação. |
| Planos e dispositivos | Escolha um plano e um dispositivo local ou em nuvem autorizado. Acompanhe a fila, as tentativas e a limpeza. Repita uma execução com as entradas originais após nova verificação de acesso. |
| Testes manuais | Atribua casos e registre observações e resultados por etapa. Consulte o resultado manual e as evidências do navegador para a mesma versão do caso. |
| Defeitos e retestes | Abra um defeito a partir de uma falha, anexe evidências, acompanhe a correção e vincule o reteste à execução original. |
| Relatórios e diagnóstico | Examine diferenças entre valores esperados e observados, capturas de tela e rastreamentos do Playwright. Correlacione requisições com logs, trechos de código e consultas de leitura ao banco de dados, conforme suas permissões. |
| Painel de qualidade | Compare a evolução das execuções automáticas, os resultados manuais, o estado dos defeitos e a cobertura das revisões atuais dos requisitos no período escolhido. |
| Assistência por IA | Peça ao agente de testes que elabore casos ou investigue falhas. Revise as alterações propostas antes de confirmá-las. Configure permissões e orçamentos por modelo e consulte o consumo e o histórico de chamadas. |
| Desktop e integrações | Grave ações no navegador, consulte relatórios locais e diagnostique dispositivos. Execute tarefas autorizadas pela CLI ou pelo MCP. Agendadores externos e ferramentas de CI podem iniciar planos e obter o parecer da verificação de qualidade e os resultados em JUnit. |
| Notificações e auditoria | Filtre a caixa de entrada, abra registros relacionados e consulte as operações do espaço de trabalho ou do sistema. Escolha idioma, tema e fuso horário. |

## Arquitetura e tecnologias

Em um teste de regressão da finalização de compras, o serviço de controle fixa as versões publicadas do caso, dos dados e do ambiente. O Runtime assume a tarefa por meio de uma concessão temporária e opera a loja no Chromium. O relatório associa cada etapa às entradas usadas. Uma nova execução autorizada gera um registro próprio e preserva as evidências originais.

| Código | Tecnologias principais | Responsabilidade |
| --- | --- | --- |
| [`srv/`](srv/pyproject.toml) | Python 3.12 · Django 5.2 · Django REST Framework · Uvicorn | Oferecer a API ASGI, verificar permissões e persistir os dados pelo ORM do Django. |
| [`web/`](web/package.json) · [`ui`](packages/ui/) | TypeScript 5.9 · React 18 · Vite 6 · React Router 7 · TanStack Query & Table · Radix UI · Recharts | Implementar o console web, os editores de recursos, os relatórios e os controles compartilhados. |
| [`desktop/`](desktop/package.json) | Electron 45 · React · assistant-ui · SQLite | Abrir a conversa com o Agent após a autenticação OAuth pelo navegador. O processo principal controla a gravação, o acesso a dispositivos e o diagnóstico local por IPC restrita. |
| [`runtime/`](runtime/package.json) · [`compiler`](packages/compiler/) · [`runner-sdk`](packages/runner-sdk/) | Node.js 24 · Playwright 1.65 · Chromium | Compilar e executar testes com ferramentas de versões fixas, independentes do Electron. |
| [`contracts`](packages/contracts/) · [OpenAPI](packages/contracts/openapi/platform.yaml) | JSON Schema · Pydantic · jsonschema · Ajv | Validar requisições, definições de recursos e mensagens de execução em Python e TypeScript. |
| [`ai`](srv/ai/) · [`agent`](srv/agent/) · [`mcp_api`](srv/mcp_api/) | OpenAI SDK · Anthropic SDK · MCP · SSE | Transmitir respostas progressivamente, autorizar o uso de ferramentas e registrar o consumo dos modelos no servidor. |
| [`deploy/`](deploy/) · [`build.sh`](build.sh) | MySQL 8.4 LTS · S3 · Hatchling · systemd | Armazenar dados e filas no MySQL. A arquitetura de produção prevê armazenamento S3 compartilhado para artefatos. Uma avaliação local pode usar um diretório de arquivos. |

A aplicação usa Tailwind CSS 3. A [galeria de componentes](web/vendor/README.md) também usa Tailwind CSS 4 para compilar exemplos isolados. Os controles existentes do VeriQ têm prioridade. Novos controles do TailAdmin são destinados ao navegador e novos componentes do assistant-ui ao modo Agent no desktop.

<a id="quickstart"></a>

## Como iniciar o console web localmente

Use um shell POSIX na raiz do repositório. Prepare Python 3.12, uv, Node.js 24, pnpm 11.25.0 e MySQL 8.4. Crie um **banco de desenvolvimento** vazio com InnoDB e `utf8mb4`, conceda ao usuário permissão para executar migrações e instale os cabeçalhos do cliente nativo necessários ao `mysqlclient`.

### 1. Instale as dependências nas versões fixadas

```sh
pnpm install --frozen-lockfile
uv sync --project srv --frozen --all-groups
```

### 2. Inicialize uma nova instância

Execute esta etapa apenas uma vez. Quando solicitado, informe a URL no formato `mysql://USER:PASSWORD@HOST:3306/DATABASE`. A entrada fica oculta. O comando aplica as migrações e grava a configuração e o segredo de uso único fora do repositório.

```sh
veriq_dir="${XDG_DATA_HOME:-$HOME/.local/share}/veriq-dev"
install -d -m 0700 "$veriq_dir" "$veriq_dir/artifacts"
VERIQ_ARTIFACT_DIRECTORY="$veriq_dir/artifacts" \
  uv run --project srv --frozen --no-sync veriq_server \
  --config "$veriq_dir/veriq.json" \
  --public-url http://127.0.0.1:5173 --environment development init
```

### 3. Inicie a API e o console web

No mesmo terminal, inicie a API em `127.0.0.1:8888`.

```sh
uv run --project srv --frozen --no-sync veriq_server --config "$veriq_dir/veriq.json" serve
```

Em outro terminal, inicie o Vite a partir da raiz do repositório.

```sh
pnpm --filter @veriq/web dev
```

Abra a [configuração inicial](http://127.0.0.1:5173/setup) e use o segredo de `$veriq_dir/veriq.installation-secret` para criar a primeira conta de administrador. Proteja as chaves e a configuração. Nas próximas vezes, defina `veriq_dir` novamente, inicie os dois serviços e [entre no console](http://127.0.0.1:5173/login). A [galeria de componentes](http://127.0.0.1:5173/component-preview) está disponível sem login.

A publicação requer um processo de compilação configurado e um mecanismo aprovado. Para automatizar testes, registre um Runtime com acesso ao serviço de controle e à aplicação testada. As ferramentas do desktop podem ser abertas offline. Mantenha a conexão durante os testes.

Para testar o fluxo completo, siga o [guia do espaço de trabalho de exemplo](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/示例工作区导入与执行入门指南.md) com a [aplicação de demonstração](fixtures/demo-app/). A importação cria os recursos e o plano. Inicie a execução quando o dispositivo estiver pronto.

## Verificações de desenvolvimento

```sh
pnpm check
pnpm test
pnpm --filter @veriq/web check
pnpm --filter @veriq/web test:unit
```

Esses comandos verificam o espaço de trabalho, executam os testes de contratos, compilador, Runner SDK e Runtime, e incluem as verificações e os testes unitários da aplicação web. Os testes de navegador exigem um navegador compatível com a versão fixada do Playwright. Os [testes do servidor](srv/tests/), os [testes de ponta a ponta para navegador e desktop](tests/e2e/) e a validação da instalação nativa são executados separadamente.

## Guias e licença

[Guias do navegador](guides/browser/) · [Guias do desktop](guides/desktop/) · [Cliente de CI](scripts/veriq_ci.py) · [Guia de contribuição](AGENTS.md)

A [base de conhecimento](https://github.com/baofengbaofeng/VeriQ-Knowledge) exige acesso separado e inclui guias de [desenvolvimento local](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/开发使用与接入指南/本地开发环境与项目验证指南.md), [implantação do servidor](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/部署发布与运维恢复/服务端发行构建与安装手册.md) e [agendamento externo e CI](https://github.com/baofengbaofeng/VeriQ-Knowledge/blob/master/对外接口与集成契约/外部调度与持续集成接入规范.md).

O VeriQ é distribuído sob a licença [AGPL-3.0-only](LICENSE). Consulte os [avisos de terceiros](THIRD_PARTY_NOTICES.md) sobre as dependências incluídas.
