// Public homepage copy, including accessible labels and metadata.
const siteCopy = {
    en: {
        title: "VeriQ · Reproducible web testing",
        nav: "Main navigation",
        features: "Features",
        flow: "Workflow",
        tech: "Tech stack",
        guide: "User guide",
        language: "Language",
        menu: "Menu",
        dark: "Switch to dark mode",
        light: "Switch to light mode",
        tagline: "Open-source testing platform",
        line1: "Repeat the test.",
        line2: "Trace the result.",
        intro:
            "VeriQ connects requirements, browser automation and manual testing. Investigate failures " +
            "with the exact inputs, screenshots and traces from each run.",
        start: "Get started",
        explore: "Explore features",
        preview: "Quality dashboard",
        example: "Sample workspace",
        zoom: "Enlarge screenshot",
        close: "Close",
        alt: "VeriQ dashboard with 30 days of automated runs, manual tests, defects and requirement coverage",
        capTitle: "From requirement to release",
        capIntro: "Keep the team’s test cases, decisions and evidence together in one workspace.",
        requirements: "Trace requirements",
        requirementsText:
            "Import Word, Excel, Markdown or XMind. Link the exact passage to a published case and " +
            "see which requirements still need tests.",
        design: "Reuse test steps",
        designText:
            "Define page elements, flows and assertions once. Build suites from reviewed versions and " +
            "run them against different datasets.",
        run: "Run in Chromium",
        runText:
            "Send a plan to an authorized local or cloud device. The Runtime uses a pinned browser " +
            "toolchain and records every attempt.",
        manual: "Manage manual tests",
        manualText:
            "Assign cases, record observations and open a defect from a failed step. Follow the fix " +
            "through retesting without losing the original evidence.",
        ai: "Investigate with AI",
        aiText:
            "Ask the Test Agent to examine a report or draft a case. Review its proposals before " +
            "confirming changes and track model usage by workspace.",
        ci: "Connect your CI pipeline",
        ciText:
            "Trigger plans from your scheduler, retrieve JUnit results and use quality gates to " +
            "decide whether a build should proceed.",
        flowTitle: "Why did checkout fail?",
        flowIntro: "Follow a sample regression from the original rule to a verified fix.",
        s0: "Requirement",
        s1: "Run",
        s2: "Evidence",
        s3: "Retest",
        w0: "Link the shipping rule",
        w1: "Run the boundary case",
        w2: "Compare the totals",
        w3: "Verify the fix",
        d0: "Orders of $50 or more ship free. Link this line in the requirement to the checkout case.",
        d1: "Use a cart worth exactly $50. The browser adds the item, opens checkout and checks the total.",
        d2:
            "The checkout screenshot shows a $5 shipping charge. Attach the failed assertion to a " +
            "defect so the developer can reproduce it.",
        d3:
            "Rerun the same case with the original inputs after the fix. The new result shows free " +
            "shipping and retains a link to the failure.",
        stackTitle: "How VeriQ runs your tests",
        stackIntro:
            "The control service manages versions and permissions. A separate Runtime runs the " +
            "browser close to the application under test.",
        web: "Web console",
        desktop: "Desktop workbench",
        control: "Control service",
        engine: "Execution engine",
        storage: "Data and artifacts",
        integration: "APIs and AI",
        next: "Try VeriQ locally",
        nextText: "Start the console, import a sample workspace and run your first regression test.",
        setup: "Read the setup guide",
        repo: "View on GitHub",
        status: "In development",
    },
    zh: {
        title: "VeriQ · 可复现的 Web 测试",
        nav: "主要导航",
        features: "产品功能",
        flow: "工作流程",
        tech: "技术栈",
        guide: "使用指南",
        language: "语言",
        menu: "菜单",
        dark: "切换到深色主题",
        light: "切换到浅色主题",
        tagline: "开源测试平台",
        line1: "复现每次测试，",
        line2: "追溯每个结果。",
        intro:
            "VeriQ 将需求、浏览器自动化和人工测试关联起来。测试失败时，从每一步的输入、" + "截图和追踪记录里找到原因。",
        start: "快速开始",
        explore: "了解功能",
        preview: "质量看板",
        example: "示例工作区",
        zoom: "放大截图",
        close: "关闭",
        alt: "VeriQ 质量看板，展示最近 30 天的自动化运行、人工测试、缺陷与需求覆盖率",
        capTitle: "从需求到发布",
        capIntro: "团队在同一工作区管理用例、核对结果、查看证据。",
        requirements: "追溯需求原文",
        requirementsText: "导入 Word、Excel、Markdown 或 XMind，把原文位置关联到已发布的用例，找出尚未覆盖的需求。",
        design: "复用测试步骤",
        designText: "将元素、流程和断言整理成可复用的资源。用审核过的版本编排套件，再换用不同数据集执行。",
        run: "在 Chromium 中执行",
        runText: "将计划交给已授权的本机或云端设备。Runtime 使用固定版本的浏览器工具链，记录每次执行尝试。",
        manual: "跟踪人工测试",
        manualText: "分派用例、逐步记录观察结果，从失败记录登记缺陷。跟进修复与复测，保留原始证据。",
        ai: "与 AI 一起排查失败",
        aiText: "让测试 Agent 分析报告或起草用例。审核提议后再确认变更，并按工作区查看模型用量。",
        ci: "接入持续集成",
        ciText: "由外部调度器触发计划，获取 JUnit 结果，根据质量门禁结论决定构建能否继续。",
        flowTitle: "结算测试为什么失败？",
        flowIntro: "跟随一个回归测试示例，从需求原文追溯到修复验证。",
        s0: "需求",
        s1: "执行",
        s2: "证据",
        s3: "复测",
        w0: "关联运费规则",
        w1: "执行边界用例",
        w2: "比对订单总额",
        w3: "验证修复",
        d0: "订单满 50 美元免运费。将这条需求原文关联到结算用例。",
        d1: "使用恰好 50 美元的购物车。浏览器添加商品、进入结算页并核对总额。",
        d2: "结算页截图显示多收了 5 美元运费。把失败的断言关联到缺陷，方便开发者复现。",
        d3: "修复后用原始输入重跑同一用例。新结果显示运费为零，仍能回查原始失败。",
        stackTitle: "测试如何运行",
        stackIntro: "控制服务管理版本与权限，独立 Runtime 在能访问被测应用的设备上运行浏览器。",
        web: "浏览器管理台",
        desktop: "桌面工作台",
        control: "控制服务",
        engine: "执行引擎",
        storage: "数据与制品",
        integration: "接口与 AI",
        next: "在本地体验 VeriQ",
        nextText: "启动管理台，导入示例工作区，执行第一次回归测试。",
        setup: "查看安装步骤",
        repo: "查看 GitHub 源码",
        status: "开发中",
    },
    ja: {
        title: "VeriQ · 再現できる Web テスト",
        nav: "メインナビゲーション",
        features: "機能",
        flow: "ワークフロー",
        tech: "技術構成",
        guide: "ガイド（英語）",
        language: "言語",
        menu: "メニュー",
        dark: "ダークテーマに切り替え",
        light: "ライトテーマに切り替え",
        tagline: "オープンソースのテスト基盤",
        line1: "テストを再現。",
        line2: "結果を追跡。",
        intro:
            "VeriQ は要件とブラウザーの自動テスト、手動テストを結び付けます。実行時の入力、" +
            "スクリーンショット、トレースから失敗の原因を調べられます。",
        start: "はじめる",
        explore: "機能を見る",
        preview: "品質ダッシュボード",
        example: "サンプルワークスペース",
        zoom: "画像を拡大",
        close: "閉じる",
        alt: "直近 30 日間の自動テスト、手動テスト、不具合、要件カバー率を示す VeriQ の英語画面",
        capTitle: "要件からリリースまで",
        capIntro: "チームのテストケース、判定、証跡を一つのワークスペースにまとめます。",
        requirements: "要件をたどる",
        requirementsText:
            "Word、Excel、Markdown、XMind を取り込み、" +
            "原文の該当箇所と公開済みケースを紐づけて未対応の要件を確認します。",
        design: "手順を再利用",
        designText:
            "画面要素、フロー、アサーションを共通化。レビュー済みの版でスイートを組み、" +
            "異なるデータで実行できます。",
        run: "Chromium で実行",
        runText:
            "許可されたローカル端末やクラウド端末に計画を送信。Runtime " +
            "が固定バージョンのブラウザー環境で各試行を記録します。",
        manual: "手動テストを管理",
        manualText:
            "担当者を決めて観察結果を記録し、失敗から不具合を登録。" +
            "最初の証跡を残したまま修正と再テストを追跡できます。",
        ai: "AI と原因を調査",
        aiText:
            "テスト Agent にレポート分析やケースの下書きを依頼。変更案を確認して承認し、" +
            "使用量をワークスペース単位で把握できます。",
        ci: "CI に組み込む",
        ciText:
            "スケジューラーから計画を起動し、JUnit の結果を取得。" + "品質ゲートの判定をビルドの続行条件に使えます。",
        flowTitle: "決済テストが失敗した理由は？",
        flowIntro: "要件から修正の確認まで、回帰テストの例をたどります。",
        s0: "要件",
        s1: "実行",
        s2: "証跡",
        s3: "再テスト",
        w0: "配送料の条件を紐づける",
        w1: "境界値で実行する",
        w2: "合計金額を比較する",
        w3: "修正を確認する",
        d0: "50 ドル以上の注文は送料無料。この一文を決済ケースに紐づけます。",
        d1: "商品をカートに入れ、ちょうど 50 ドルで決済画面に進み、合計を確認します。",
        d2:
            "画面には送料 5 ドルが加算されています。開発者が再現できるように、" +
            "失敗したアサーションを不具合に紐づけます。",
        d3: "修正後に同じ入力で再実行。送料がゼロになり、元の失敗もリンクから確認できます。",
        stackTitle: "テストを支える仕組み",
        stackIntro:
            "制御サービスがバージョンと権限を管理し、テスト対象に接続できる端末で独立した Runtime " +
            "がブラウザーを操作します。",
        web: "Web コンソール",
        desktop: "デスクトップアプリ",
        control: "制御サービス",
        engine: "実行エンジン",
        storage: "データと成果物",
        integration: "API と AI",
        next: "ローカルで試す",
        nextText: "コンソールを起動し、サンプルワークスペースを取り込んで、最初の回帰テストを実行しましょう。",
        setup: "セットアップ手順",
        repo: "GitHub で見る",
        status: "開発中",
    },
    pt: {
        title: "VeriQ · Testes web reproduzíveis",
        nav: "Navegação principal",
        features: "Recursos",
        flow: "Fluxo de trabalho",
        tech: "Tecnologias",
        guide: "Guia em inglês",
        language: "Idioma",
        menu: "Menu",
        dark: "Usar tema escuro",
        light: "Usar tema claro",
        tagline: "Plataforma de testes de código aberto",
        line1: "Repita o teste.",
        line2: "Rastreie o resultado.",
        intro:
            "O VeriQ conecta requisitos, automação no navegador e testes manuais. Investigue falhas " +
            "com os dados, as capturas de tela e os rastreamentos de cada execução.",
        start: "Começar",
        explore: "Explorar recursos",
        preview: "Painel de qualidade",
        example: "Espaço de exemplo",
        zoom: "Ampliar captura",
        close: "Fechar",
        alt:
            "Painel do VeriQ em inglês com 30 dias de automação, testes manuais, defeitos e cobertura " +
            "de requisitos",
        capTitle: "Do requisito à entrega",
        capIntro: "Reúna casos de teste, decisões e evidências da equipe em um só lugar.",
        requirements: "Rastreie requisitos",
        requirementsText:
            "Importe Word, Excel, Markdown ou XMind. Vincule o trecho exato ao caso publicado e " +
            "identifique requisitos sem testes.",
        design: "Reutilize etapas",
        designText:
            "Defina elementos, fluxos e asserções uma vez. Monte suítes com versões revisadas e use " +
            "conjuntos de dados diferentes.",
        run: "Execute no Chromium",
        runText:
            "Envie um plano a um dispositivo autorizado, local ou na nuvem. O Runtime fixa a versão " +
            "do navegador e registra cada tentativa.",
        manual: "Gerencie testes manuais",
        manualText:
            "Atribua casos, registre observações e abra defeitos a partir de falhas. Acompanhe " +
            "correções e retestes preservando as evidências originais.",
        ai: "Investigue com IA",
        aiText:
            "Peça ao agente que analise um relatório ou crie um caso. Revise as propostas antes de " +
            "confirmar alterações e acompanhe o consumo por espaço.",
        ci: "Integre à sua CI",
        ciText:
            "Inicie planos pelo agendador, obtenha resultados JUnit e use critérios de qualidade para " +
            "decidir se a entrega pode avançar.",
        flowTitle: "Por que a compra falhou?",
        flowIntro: "Acompanhe um exemplo de regressão desde a regra original até a correção verificada.",
        s0: "Requisito",
        s1: "Execução",
        s2: "Evidências",
        s3: "Reteste",
        w0: "Vincule a regra de frete",
        w1: "Teste o valor limite",
        w2: "Compare os totais",
        w3: "Verifique a correção",
        d0: "Pedidos de US$ 50 ou mais têm frete grátis. Vincule esse trecho ao caso de finalização " + "da compra.",
        d1:
            "Use um carrinho de exatamente US$ 50. O navegador adiciona o item, abre o pagamento e " +
            "confere o total.",
        d2:
            "A captura mostra US$ 5 de frete. Vincule a asserção que falhou ao defeito para que a " +
            "equipe possa reproduzi-lo.",
        d3:
            "Após a correção, repita o caso com os dados originais. O novo resultado mostra frete " +
            "grátis e mantém o vínculo com a falha.",
        stackTitle: "Como o VeriQ executa os testes",
        stackIntro:
            "O serviço de controle gerencia versões e permissões. Um Runtime separado opera o " +
            "navegador em um dispositivo com acesso à aplicação.",
        web: "Console web",
        desktop: "Aplicativo para desktop",
        control: "Serviço de controle",
        engine: "Motor de execução",
        storage: "Dados e artefatos",
        integration: "APIs e IA",
        next: "Experimente o VeriQ localmente",
        nextText: "Inicie o console, importe um espaço de exemplo e execute seu primeiro teste de regressão.",
        setup: "Ver instruções de instalação",
        repo: "Ver no GitHub",
        status: "Em desenvolvimento",
    },
    es: {
        title: "VeriQ · Pruebas web reproducibles",
        nav: "Navegación principal",
        features: "Funciones",
        flow: "Flujo de trabajo",
        tech: "Tecnologías",
        guide: "Guía en inglés",
        language: "Idioma",
        menu: "Menú",
        dark: "Activar tema oscuro",
        light: "Activar tema claro",
        tagline: "Plataforma de pruebas de código abierto",
        line1: "Repite la prueba.",
        line2: "Rastrea el resultado.",
        intro:
            "VeriQ conecta requisitos, automatización del navegador y pruebas manuales. Investiga " +
            "cada fallo con los datos, las capturas y las trazas de esa ejecución.",
        start: "Empezar",
        explore: "Explorar funciones",
        preview: "Panel de calidad",
        example: "Espacio de ejemplo",
        zoom: "Ampliar captura",
        close: "Cerrar",
        alt:
            "Panel de VeriQ en inglés con 30 días de pruebas automáticas y manuales, defectos y " +
            "cobertura de requisitos",
        capTitle: "Del requisito a la entrega",
        capIntro: "Reúne los casos de prueba, las decisiones y las evidencias del equipo en un solo espacio.",
        requirements: "Rastrea requisitos",
        requirementsText:
            "Importa Word, Excel, Markdown o XMind. Vincula un fragmento al caso publicado y detecta " +
            "requisitos sin pruebas.",
        design: "Reutiliza pasos",
        designText:
            "Define elementos, flujos y aserciones una sola vez. Crea conjuntos de pruebas con " +
            "versiones revisadas y utiliza distintos datos.",
        run: "Ejecuta en Chromium",
        runText:
            "Envía un plan a un dispositivo autorizado, local o en la nube. El Runtime usa una " +
            "versión fija del navegador y registra cada intento.",
        manual: "Gestiona pruebas manuales",
        manualText:
            "Asigna casos, anota observaciones y registra defectos a partir de un fallo. Sigue la " +
            "corrección y la nueva prueba sin perder las evidencias originales.",
        ai: "Investiga con IA",
        aiText:
            "Pide al agente que analice un informe o prepare un caso. Revisa los cambios antes de " +
            "confirmarlos y consulta el consumo por espacio.",
        ci: "Integra tu sistema de CI",
        ciText:
            "Inicia planes desde el programador de tareas, recoge los resultados JUnit y decide si la " +
            "compilación puede continuar según los controles de calidad.",
        flowTitle: "¿Por qué falló la compra?",
        flowIntro: "Sigue una prueba de regresión desde la regla original hasta la verificación de la corrección.",
        s0: "Requisito",
        s1: "Ejecución",
        s2: "Evidencias",
        s3: "Repetición",
        w0: "Vincula la regla de envío",
        w1: "Prueba el valor límite",
        w2: "Compara los totales",
        w3: "Verifica la corrección",
        d0: "Los pedidos de 50 USD o más tienen envío gratuito. Vincula esta regla al caso de compra.",
        d1:
            "Prueba con un carrito de exactamente 50 USD. El navegador añade el artículo, abre el " +
            "pago y comprueba el total.",
        d2:
            "La captura muestra un cargo de 5 USD por el envío. Adjunta la aserción fallida al " +
            "defecto para que el equipo pueda reproducirlo.",
        d3:
            "Tras la corrección, repite el caso con los datos originales. El nuevo resultado muestra " +
            "envío gratuito y conserva el enlace al fallo.",
        stackTitle: "Cómo ejecuta las pruebas VeriQ",
        stackIntro:
            "El servicio de control gestiona versiones y permisos. Un Runtime independiente maneja el " +
            "navegador en un dispositivo con acceso a la aplicación.",
        web: "Consola web",
        desktop: "Aplicación de escritorio",
        control: "Servicio de control",
        engine: "Motor de ejecución",
        storage: "Datos y artefactos",
        integration: "API e IA",
        next: "Prueba VeriQ en local",
        nextText: "Inicia la consola, importa un espacio de ejemplo y ejecuta tu primera prueba de regresión.",
        setup: "Ver instrucciones de instalación",
        repo: "Ver en GitHub",
        status: "En desarrollo",
    },
};
