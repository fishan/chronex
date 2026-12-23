#!/usr/bin/env node
// scripts/generate-youtube-subs.js
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
/**
 * Generates 10-language SRT subtitle files and YOUTUBE_UPLOAD_GUIDE.md
 * (localized titles, descriptions, tags, pinned comments) in E:\chronex_youtube\.
 */

const fs = require('fs');
const path = require('path');

const OUT_ROOT = 'E:\\chronex_youtube';
const SUBS_DIR = path.join(OUT_ROOT, 'subtitles');
fs.mkdirSync(SUBS_DIR, { recursive: true });

const LANGS = ['en', 'ru', 'zh-cn', 'ja', 'hi', 'fr', 'de', 'es', 'pt-br', 'it'];

const SUB_DATA = {
    '01_token_savings_context_health': {
        timings: [
            ['00:00:00,200', '00:00:03,200'],
            ['00:00:03,400', '00:00:07,200'],
            ['00:00:07,400', '00:00:11,500'],
            ['00:00:11,700', '00:00:16,500'],
            ['00:00:16,700', '00:00:21,500'],
            ['00:00:21,700', '00:00:26,000']
        ],
        lines: {
            en: [
                'Why does your AI agent get dumb after 10 messages?',
                'Standard agents re-read entire multi-thousand-line files — burning 43,251 tokens on one lookup.',
                'Chronex MCP queries its local sharded AST index for ONLY the function: 376 tokens (115x smaller).',
                'Checking 5 past versions overflows a 200k window (259k tokens) without Chronex — vs 769 tokens with Chronex.',
                'Set it up in 1 prompt at chronexplorer.dev: click Copy Prompt and paste to your AI agent.',
                'Chronex — Cleaner context. Smarter AI. Zero lost work. Free for personal use.'
            ],
            ru: [
                'Почему ИИ-агент начинает тупить уже после 10 сообщений?',
                'Обычный агент перечитывает целые файлы на тысячи строк — 43 251 токен на один поиск.',
                'Chronex MCP берёт из локального AST-индекса ТОЛЬКО нужную функцию: 376 токенов (в 115 раз меньше).',
                'Сбор 5 прошлых версий переполняет окно 200k (259k токенов) — с Chronex всего 769 токенов.',
                'Настройка в 1 промпт на chronexplorer.dev: нажми Copy Prompt и вставь своему ИИ-агенту.',
                'Chronex — чистый контекст, умный ИИ и ноль потерь. Бесплатно для личного использования.'
            ],
            'zh-cn': [
                '为什么你的 AI 代理在 10 条消息后就开始变笨？',
                '普通代理反复读取数千行完整文件——一次查找就消耗 43,251 tokens。',
                'Chronex MCP 通过本地分片 AST 索引仅提取目标函数：376 tokens（缩小 115 倍）。',
                '查看 5 个历史版本会撑爆 200k 上下文窗口（259k tokens），而 Chronex 只需 769 tokens。',
                '在 chronexplorer.dev 一键复制提示词，发给你的 AI 代理即可自动配置。',
                'Chronex — 更干净的上下文，更聪明的 AI，零代码丢失。个人使用永久免费。'
            ],
            ja: [
                'なぜ AI エージェントは 10 メッセージ後に急に賢さを失うのか？',
                '通常のエージェントは何千行ものファイル全体を再読み込みし、1回で 43,251 トークンを消費します。',
                'Chronex MCP はローカルの AST インデックスから必要な関数だけを抽出：376 トークン（115分の1）。',
                '過去 5 バージョンの確認は通常 259k トークンで溢れますが、Chronex ならわずか 769 トークン。',
                'chronexplorer.dev で Copy Prompt を押して AI エージェントに貼るだけで自動セットアップ完了。',
                'Chronex — クリーンなコンテキスト、賢い AI、作業ロストゼロ。個人利用は永久無料。'
            ],
            hi: [
                '10 संदेशों के बाद आपका AI एजेंट क्यों भटकने लगता है?',
                'सामान्य एजेंट पूरी हज़ारों लाइनों की फ़ाइलें बार-बार पढ़ते हैं — एक बार में 43,251 टोकन खर्च।',
                'Chronex MCP लोकल AST इंडेक्स से सिर्फ़ ज़रूरी फ़ंक्शन लाता है: 376 टोकन (115 गुना कम)।',
                '5 पुराने संस्करण देखने में 259k टोकन लगते हैं, जबकि Chronex में सिर्फ़ 769 टोकन।',
                'chronexplorer.dev पर Copy Prompt दबाएं और अपने AI एजेंट को दें — 1 प्रॉम्प्ट में सेटअप तैयार।',
                'Chronex — साफ़ कॉन्टेक्स्ट, स्मार्ट AI और ज़ीरो डेटा लॉस। व्यक्तिगत उपयोग के लिए मुफ़्त।'
            ],
            fr: [
                'Pourquoi votre agent IA devient-il confus après 10 messages ?',
                'Les agents classiques relisent des fichiers entiers de milliers de lignes — 43 251 tokens pour une recherche.',
                'Chronex MCP interroge son index AST local pour extraire UNIQUEMENT la fonction : 376 tokens (115x moins).',
                'Inspecter 5 anciennes versions sature une fenêtre de 200k (259k tokens) — contre 769 tokens avec Chronex.',
                'Configuration en 1 prompt sur chronexplorer.dev : cliquez sur Copy Prompt et collez à votre agent.',
                'Chronex — Contexte propre, IA plus fiable, zéro perte. Gratuit pour un usage personnel.'
            ],
            de: [
                'Warum wird dein KI-Agent nach 10 Nachrichten plötzlich ungenau?',
                'Normale Agenten lesen ganze Dateien mit tausenden Zeilen neu — 43.251 Tokens für eine Suche.',
                'Chronex MCP fragt den lokalen AST-Index ab und liefert NUR die Funktion: 376 Tokens (115x kleiner).',
                '5 alte Versionen sprengen ein 200k-Fenster (259k Tokens) — mit Chronex sind es nur 769 Tokens.',
                'Setup in 1 Prompt auf chronexplorer.dev: Copy Prompt klicken und an deinen KI-Agenten senden.',
                'Chronex — Sauberer Kontext, klügere KI, kein Datenverlust. Privat kostenlos.'
            ],
            es: [
                '¿Por qué tu agente de IA se vuelve torpe después de 10 mensajes?',
                'Los agentes normales releen archivos enteros de miles de líneas — 43,251 tokens por una búsqueda.',
                'Chronex MCP consulta su índice AST local y devuelve SOLO la función: 376 tokens (115x menos).',
                'Revisar 5 versiones anteriores desborda una ventana de 200k (259k tokens) — con Chronex solo 769 tokens.',
                'Configúralo en 1 prompt en chronexplorer.dev: haz clic en Copy Prompt y pégalo a tu agente.',
                'Chronex — Contexto limpio, IA más precisa y cero pérdidas. Gratis para uso personal.'
            ],
            'pt-br': [
                'Por que seu agente de IA fica confuso depois de 10 mensagens?',
                'Agentes comuns releem arquivos inteiros de milhares de linhas — 43.251 tokens em uma única busca.',
                'O Chronex MCP consulta seu índice AST local e retorna APENAS a função: 376 tokens (115x menor).',
                'Ver 5 versões antigas estoura a janela de 200k (259k tokens) — com Chronex são apenas 769 tokens.',
                'Configure em 1 prompt em chronexplorer.dev: clique em Copy Prompt e cole no seu agente de IA.',
                'Chronex — Contexto limpo, IA mais inteligente e zero perda de trabalho. Grátis para uso pessoal.'
            ],
            it: [
                'Perché il tuo agente IA perde lucidità dopo 10 messaggi?',
                'Gli agenti standard rileggono interi file da migliaia di righe — 43.251 token per una ricerca.',
                'Chronex MCP interroga il suo indice AST locale per estrarre SOLO la funzione: 376 token (115x in meno).',
                'Controllare 5 versioni passate satura 200k token (259k) — con Chronex bastano 769 token.',
                'Configurazione in 1 prompt su chronexplorer.dev: clicca Copy Prompt e incollalo al tuo agente.',
                'Chronex — Contesto pulito, IA più precisa, zero lavoro perso. Gratis per uso personale.'
            ]
        }
    },
    '02_ai_safety_net_rollback': {
        timings: [
            ['00:00:00,200', '00:00:03,000'],
            ['00:00:03,200', '00:00:07,500'],
            ['00:00:07,700', '00:00:13,000'],
            ['00:00:13,200', '00:00:19,500'],
            ['00:00:19,700', '00:00:24,000']
        ],
        lines: {
            en: [
                'AI agent broke your app? Roll back in 1 click without touching Git.',
                'Toggle AI Mode (robot icon) in the Chronicle toolbar.',
                'Every edit an external AI agent writes on disk is auto-committed silently with zero modal popups.',
                'Inspect every changed file and function visually on the interactive Evolution Map.',
                'Chronex — 100% local AI safety net. Free forever for personal use at chronexplorer.dev.'
            ],
            ru: [
                'ИИ-агент сломал проект? Откати всё в 1 клик, не трогая Git.',
                'Включи AI Mode (иконка робота) на панели Chronicle.',
                'Любые правки внешних ИИ-агентов на диске сохраняются автоматически и без модальных окон.',
                'Смотри все изменённые файлы, функции и цветные диффы на интерактивной Карте эволюции.',
                'Chronex — 100% локальная страховка для ИИ-кодинга. Бесплатно на chronexplorer.dev.'
            ],
            'zh-cn': [
                'AI 代理弄坏了你的项目？一键本地回滚，无需碰 Git。',
                '在 Chronicle 工具栏中打开 AI Mode（机器人图标）。',
                '外部 AI 代理在磁盘上的每次修改都会自动静默提交，零弹窗干扰。',
                '在交互式演化地图上直观查看所有改动的文件、函数和彩色差异。',
                'Chronex — 100% 本地 AI 安全网，个人永久免费：chronexplorer.dev。'
            ],
            ja: [
                'AI エージェントがアプリを壊した？Git を触らず 1 クリックで復元。',
                'Chronicle ツールバーの AI Mode（ロボットアイコン）をオンにします。',
                '外部 AI エージェントによるディスク変更をダイアログなしで自動コミット。',
                'インタラクティブな Evolution Map で変更ファイルと関数の差分を視覚的に確認。',
                'Chronex — 100% ローカルの AI 安全網。個人利用無料：chronexplorer.dev。'
            ],
            hi: [
                'AI एजेंट ने ऐप तोड़ दिया? Git छुए बिना 1 क्लिक में रोलबैक करें।',
                'Chronicle टूलबार में AI Mode (रोबोट आइकन) चालू करें।',
                'बाहरी AI एजेंट द्वारा डिस्क पर किए गए हर बदलाव बिना किसी पॉपअप के ऑटो-कमिट होते हैं।',
                'इंटरैक्टिव Evolution Map पर हर बदली फ़ाइल और फ़ंक्शन का diff देखें।',
                'Chronex — 100% लोकल AI सेफ़्टी नेट। व्यक्तिगत उपयोग के लिए मुफ़्त: chronexplorer.dev।'
            ],
            fr: [
                'Un agent IA a cassé votre projet ? Revenez en arrière en 1 clic sans toucher à Git.',
                'Activez le mode IA (icône robot) dans la barre Chronicle.',
                'Chaque modification sur disque par un agent IA est enregistrée automatiquement sans fenêtres modales.',
                'Inspectez visuellement chaque fichier et fonction modifiés sur la carte d’évolution.',
                'Chronex — Filet de sécurité IA 100 % local. Gratuit pour un usage personnel sur chronexplorer.dev.'
            ],
            de: [
                'KI-Agent hat deine App zerstört? 1-Klick-Rollback ganz ohne Git.',
                'Aktiviere den AI Mode (Roboter-Symbol) in der Chronicle-Leiste.',
                'Jede Dateiänderung externer KI-Agenten wird lautlos ohne störende Dialoge gespeichert.',
                'Prüfe geänderte Dateien, Funktionen und Diffs visuell auf der Evolution Map.',
                'Chronex — 100 % lokales KI-Sicherheitsnetz. Privat kostenlos auf chronexplorer.dev.'
            ],
            es: [
                '¿Un agente de IA rompió tu app? Vuelve atrás en 1 clic sin tocar Git.',
                'Activa el Modo IA (icono de robot) en la barra de Chronicle.',
                'Cada cambio que un agente externo escriba en disco se guarda automáticamente sin ventanas molestas.',
                'Inspecciona archivos, funciones y diffs a color en el Mapa de Evolución interactivo.',
                'Chronex — Red de seguridad IA 100 % local. Gratis para uso personal en chronexplorer.dev.'
            ],
            'pt-br': [
                'O agente de IA quebrou seu app? Volte atrás em 1 clique sem tocar no Git.',
                'Ative o Modo IA (ícone de robô) na barra do Chronicle.',
                'Cada edição de agentes externos no disco é gravada automaticamente sem diálogos modais.',
                'Inspecione arquivos, funções e diffs coloridos no Mapa de Evolução interativo.',
                'Chronex — Rede de segurança IA 100% local. Grátis para uso pessoal em chronexplorer.dev.'
            ],
            it: [
                'L’agente IA ha rotto l’app? Ripristina tutto in 1 clic senza toccare Git.',
                'Attiva la Modalità IA (icona robot) nella barra di Chronicle.',
                'Ogni modifica su disco degli agenti esterni viene salvata automaticamente senza finestre modali.',
                'Esplora file, funzioni e diff a colori sulla Mappa di Evoluzione interattiva.',
                'Chronex — Rete di sicurezza IA 100% locale. Gratis per uso personale su chronexplorer.dev.'
            ]
        }
    },
    '03_fearless_tracks_experiments': {
        timings: [
            ['00:00:00,200', '00:00:03,000'],
            ['00:00:03,200', '00:00:08,500'],
            ['00:00:08,700', '00:00:13,500'],
            ['00:00:13,700', '00:00:18,500'],
            ['00:00:18,700', '00:00:24,000']
        ],
        lines: {
            en: [
                'Test wild AI ideas without ever touching Git branches or git stash.',
                'Create an isolated Chronex Track for your bold experiment.',
                'Edit freely — your main workspace stays 100% untouched.',
                'Pin a named Checkpoint at any milestone, and switch back to main in 1 click.',
                'Parallel realities for your code — free for personal use at chronexplorer.dev.'
            ],
            ru: [
                'Проверяй смелые идеи ИИ без веток Git и конфликтов git stash.',
                'Создай изолированный трек Chronex для эксперимента.',
                'Редактируй свободно — основная версия проекта остаётся нетронутой.',
                'Зафиксируй Чекпоинт и возвращайся на main одним кликом — файлы восстановятся мгновенно.',
                'Параллельные реальности для твоего кода — бесплатно на chronexplorer.dev.'
            ],
            'zh-cn': [
                '大胆尝试 AI 创意，无需创建 Git 分支或处理 git stash 冲突。',
                '为你的实验创建一个隔离的 Chronex 轨道。',
                '放心修改代码——主工作区保持 100% 完好无损。',
                '随时固定检查点，一键切换回 main，整个工作区瞬间恢复。',
                '代码的平行现实——个人永久免费：chronexplorer.dev。'
            ],
            ja: [
                'Git ブランチや git stash に触れずに大胆な AI のアイデアを実験。',
                '実験用の独立した Chronex トラックを作成します。',
                '自由に編集しても、main の状態は 100% 安全なまま。',
                'マイルストーンにチェックポイントを保存し、1 クリックで main に復元。',
                'コードのためのパラレルワールド — 個人利用無料：chronexplorer.dev。'
            ],
            hi: [
                'Git ब्रांच या git stash छुए बिना बड़े AI प्रयोग आज़माएं।',
                'अपने प्रयोग के लिए एक अलग Chronex ट्रैक बनाएं।',
                'बेझिझक एडिट करें — आपका main वर्कस्पेस 100% सुरक्षित रहता है।',
                'चेकपॉइंट सेव करें और 1 क्लिक में वापस main पर लौटें।',
                'कोड के लिए समानांतर वास्तविकताएं — chronexplorer.dev पर मुफ़्त।'
            ],
            fr: [
                'Testez des idées IA audacieuses sans jamais toucher aux branches Git ni à git stash.',
                'Créez une piste Chronex isolée pour votre expérience.',
                'Modifiez librement : votre branche main reste intacte à 100 %.',
                'Épinglez un Checkpoint et revenez sur main en 1 clic.',
                'Des réalités parallèles pour votre code — gratuit sur chronexplorer.dev.'
            ],
            de: [
                'Teste gewagte KI-Ideen ganz ohne Git-Branches oder git stash.',
                'Erstelle einen isolierten Chronex-Track für dein Experiment.',
                'Bearbeite frei — dein main-Workspace bleibt zu 100 % unberührt.',
                'Setze einen Checkpoint und wechsle mit 1 Klick zurück zu main.',
                'Parallele Realitäten für deinen Code — privat kostenlos auf chronexplorer.dev.'
            ],
            es: [
                'Prueba ideas arriesgadas con IA sin tocar ramas de Git ni git stash.',
                'Crea un Track aislado en Chronex para tu experimento.',
                'Edita con libertad: tu espacio principal queda 100 % intacto.',
                'Fija un Checkpoint y vuelve a main con 1 clic.',
                'Realidades paralelas para tu código — gratis en chronexplorer.dev.'
            ],
            'pt-br': [
                'Teste ideias ousadas com IA sem mexer em branches do Git ou git stash.',
                'Crie uma Trilha isolada no Chronex para seu experimento.',
                'Edite livremente — sua versão principal permanece 100% intacta.',
                'Fixe um Checkpoint e volte para main em 1 clique.',
                'Realidades paralelas para seu código — grátis em chronexplorer.dev.'
            ],
            it: [
                'Prova idee audaci con l’IA senza mai toccare branch Git o git stash.',
                'Crea una Traccia Chronex isolata per il tuo esperimento.',
                'Modifica liberamente: il tuo workspace principale resta intatto al 100%.',
                'Fissa un Checkpoint e torna su main in 1 clic.',
                'Realtà parallele per il tuo codice — gratis su chronexplorer.dev.'
            ]
        }
    },
    '04_one_prompt_setup': {
        timings: [
            ['00:00:00,200', '00:00:03,000'],
            ['00:00:03,200', '00:00:06,500'],
            ['00:00:06,700', '00:00:11,500'],
            ['00:00:11,700', '00:00:16,500'],
            ['00:00:16,700', '00:00:21,000']
        ],
        lines: {
            en: [
                'Give Claude Code, Cursor, or Antigravity a local Time Machine in 10 seconds.',
                'Open chronexplorer.dev and click Copy Prompt.',
                'Explore ready-to-use AI Workflow Playbooks right below to keep agents disciplined.',
                'Your agent reads chronexplorer.dev/setup.md and installs Chronex, 34 MCP tools, and SKILL.md.',
                '1 prompt. 34 MCP tools. Zero telemetry. Free at chronexplorer.dev.'
            ],
            ru: [
                'Дай Claude Code, Cursor или Antigravity локальную машину времени за 10 секунд.',
                'Открой chronexplorer.dev и нажми «Скопировать промпт».',
                'Ниже — готовые рабочие промпты (Playbooks), чтобы приучить ИИ работать чисто и системно.',
                'Агент сам читает chronexplorer.dev/setup.md и ставит расширение, 34 MCP-инструмента и SKILL.md.',
                '1 промпт. 34 MCP-инструмента. Ноль телеметрии. Бесплатно на chronexplorer.dev.'
            ],
            'zh-cn': [
                '10 秒内为 Claude Code、Cursor 或 Antigravity 装上本地时光机。',
                '打开 chronexplorer.dev 并点击复制提示词。',
                '下方还有开箱即用的 AI 工作流提示词，让代理规范作业。',
                '代理自动读取 chronexplorer.dev/setup.md，安装扩展、34 个 MCP 工具和 SKILL.md。',
                '1 条提示词，34 个 MCP 工具，零遥测。免费获取：chronexplorer.dev。'
            ],
            ja: [
                'Claude Code / Cursor / Antigravity に 10 秒でローカルタイムマシンを導入。',
                'chronexplorer.dev を開いて Copy Prompt をクリック。',
                '下のワークフロー用プロンプト集で AI に規律ある開発手順を覚えさせられます。',
                'エージェントが setup.md を読み、拡張機能・34 個の MCP ツール・SKILL.md を自動設定。',
                '1 プロンプト・34 MCP ツール・テレメトリゼロ。無料：chronexplorer.dev。'
            ],
            hi: [
                'Claude Code, Cursor या Antigravity को 10 सेकंड में लोकल टाइम मशीन दें।',
                'chronexplorer.dev खोलें और Copy Prompt पर क्लिक करें।',
                'नीचे तैयार AI Workflow Playbooks भी दिए गए हैं ताकि एजेंट अनुशासन से काम करें।',
                'आपका एजेंट setup.md पढ़कर एक्सटेंशन, 34 MCP टूल और SKILL.md खुद सेटअप कर देता है।',
                '1 प्रॉम्प्ट, 34 MCP टूल, ज़ीरो टेलीमेट्री — chronexplorer.dev पर मुफ़्त।'
            ],
            fr: [
                'Offrez une machine à remonter le temps à Claude Code, Cursor ou Antigravity en 10 secondes.',
                'Ouvrez chronexplorer.dev et cliquez sur Copier le prompt.',
                'Découvrez juste dessous les playbooks IA prêts à l’emploi pour un flux propre.',
                'Votre agent lit setup.md et installe Chronex, les 34 outils MCP et SKILL.md.',
                '1 prompt. 34 outils MCP. Zéro télémétrie. Gratuit sur chronexplorer.dev.'
            ],
            de: [
                'Gib Claude Code, Cursor oder Antigravity in 10 Sekunden eine lokale Zeitmaschine.',
                'Öffne chronexplorer.dev und klicke auf Prompt kopieren.',
                'Direkt darunter findest du fertige KI-Workflow-Playbooks für sauberes Arbeiten.',
                'Dein Agent liest setup.md und richtet Chronex, 34 MCP-Tools und SKILL.md selbst ein.',
                '1 Prompt. 34 MCP-Tools. Null Telemetrie. Kostenlos auf chronexplorer.dev.'
            ],
            es: [
                'Dale a Claude Code, Cursor o Antigravity una máquina del tiempo en 10 segundos.',
                'Abre chronexplorer.dev y haz clic en Copiar prompt.',
                'Explora los playbooks listos para usar justo debajo para mantener a tu IA disciplinada.',
                'Tu agente lee setup.md e instala Chronex, las 34 herramientas MCP y SKILL.md.',
                '1 prompt. 34 herramientas MCP. Cero telemetría. Gratis en chronexplorer.dev.'
            ],
            'pt-br': [
                'Dê ao Claude Code, Cursor ou Antigravity uma máquina do tempo local em 10 segundos.',
                'Abra chronexplorer.dev e clique em Copiar prompt.',
                'Logo abaixo há playbooks prontos para manter seu agente disciplinado.',
                'Seu agente lê setup.md e instala o Chronex, 34 ferramentas MCP e SKILL.md.',
                '1 prompt. 34 ferramentas MCP. Zero telemetria. Grátis em chronexplorer.dev.'
            ],
            it: [
                'Dai a Claude Code, Cursor o Antigravity una macchina del tempo locale in 10 secondi.',
                'Apri chronexplorer.dev e clicca Copia prompt.',
                'Subito sotto trovi i playbook pronti per lavorare in modo ordinato con l’IA.',
                'Il tuo agente legge setup.md e installa Chronex, 34 strumenti MCP e SKILL.md.',
                '1 prompt. 34 strumenti MCP. Zero telemetria. Gratis su chronexplorer.dev.'
            ]
        }
    },
    '05_timeline_replacement_diff': {
        timings: [
            ['00:00:00,200', '00:00:03,000'],
            ['00:00:03,200', '00:00:08,500'],
            ['00:00:08,700', '00:00:14,500'],
            ['00:00:14,700', '00:00:19,500']
        ],
        lines: {
            en: [
                "What VS Code's built-in Timeline should have been in the AI era.",
                'Step through every micro-save with compact @fishan/cdiff deltas and full-color Monaco Diff.',
                'Click the Diff header to cycle smoothly: 50% split → 100% fullscreen → hidden.',
                'Never lose a single line of code again — free at chronexplorer.dev.'
            ],
            ru: [
                'Каким должен был быть встроенный Timeline в VS Code в эпоху ИИ.',
                'Листай каждое микро-сохранение с компактными дельтами cdiff и цветным Monaco Diff.',
                'Клик по заголовку Diff переключает размер по кругу: 50% → 100% на весь экран → скрыт.',
                'Ни одна строчка кода больше не потеряется — бесплатно на chronexplorer.dev.'
            ],
            'zh-cn': [
                'AI 时代 VS Code 内置 Timeline 本该有的样子。',
                '借助紧凑的 cdiff 增量与全彩 Monaco Diff 逐步回看每次微保存。',
                '点击 Diff 标题即可循环切换：50% 分屏 → 100% 全屏 → 折叠隐藏。',
                '从此不再丢失任何一行代码——免费获取：chronexplorer.dev。'
            ],
            ja: [
                'AI 時代の VS Code 標準 Timeline は本来こうあるべきでした。',
                '軽量な cdiff デルタとフルカラー Monaco Diff で微細な変更履歴を自在に閲覧。',
                'Diff ヘッダーをクリックして 50% → 100% 全画面 → 非表示をスムーズに切替。',
                'もう 1 行もコードを失わない — 無料：chronexplorer.dev。'
            ],
            hi: [
                'AI युग में VS Code का बिल्ट-इन Timeline ऐसा ही होना चाहिए था।',
                'कॉम्पैक्ट cdiff डेल्टा और रंगीन Monaco Diff के साथ हर माइक्रो-सेव देखें।',
                'Diff हेडर पर क्लिक करके 50% → 100% फुलस्क्रीन → छिपा हुआ मोड बदलें।',
                'अब एक भी लाइन कभी नहीं खोएगी — chronexplorer.dev पर मुफ़्त।'
            ],
            fr: [
                'Ce que la Timeline intégrée de VS Code aurait dû être à l’ère de l’IA.',
                'Parcourez chaque micro-sauvegarde avec cdiff et Monaco Diff en couleur.',
                'Cliquez sur l’en-tête Diff pour alterner : 50 % → 100 % plein écran → masqué.',
                'Ne perdez plus jamais une ligne de code — gratuit sur chronexplorer.dev.'
            ],
            de: [
                'Was VS Codes eingebaute Timeline im KI-Zeitalter hätte sein sollen.',
                'Springe durch jeden Micro-Save mit kompakten cdiff-Deltas und farbigem Monaco Diff.',
                'Klicke auf den Diff-Header: 50 % → 100 % Vollbild → ausgeblendet.',
                'Nie wieder eine einzige Zeile Code verlieren — kostenlos auf chronexplorer.dev.'
            ],
            es: [
                'Lo que la línea de tiempo integrada de VS Code debió ser en la era de la IA.',
                'Recorre cada micro-guardado con deltas cdiff y Monaco Diff a todo color.',
                'Haz clic en el encabezado Diff para alternar: 50 % → 100 % pantalla completa → oculto.',
                'No vuelvas a perder una sola línea de código — gratis en chronexplorer.dev.'
            ],
            'pt-br': [
                'O que a Timeline nativa do VS Code deveria ter sido na era da IA.',
                'Navegue por cada micro-salvamento com deltas cdiff e Monaco Diff colorido.',
                'Clique no cabeçalho do Diff para alternar: 50% → 100% tela cheia → recolhido.',
                'Nunca mais perca uma única linha de código — grátis em chronexplorer.dev.'
            ],
            it: [
                'Ciò che la Timeline integrata di VS Code avrebbe dovuto essere nell’era dell’IA.',
                'Esplora ogni micro-salvataggio con delta cdiff e Monaco Diff a colori.',
                'Clicca sull’intestazione Diff per alternare: 50% → 100% schermo intero → nascosto.',
                'Non perdere mai più una riga di codice — gratis su chronexplorer.dev.'
            ]
        }
    },
    '06_margin_notes_and_workshop': {
        timings: [
            ['00:00:00,200', '00:00:03,000'],
            ['00:00:03,200', '00:00:09,000'],
            ['00:00:09,200', '00:00:15,000'],
            ['00:00:15,200', '00:00:21,000']
        ],
        lines: {
            en: [
                'Private inline Margin Notes on code lines — zero Git diff noise.',
                'Right-click any line or click + in the gutter to attach a private Markdown note.',
                'Insert code above? Notes shift automatically — stored locally in .workshop.',
                'Plus Pro Explorer Collect Links for 10+ languages — free at chronexplorer.dev.'
            ],
            ru: [
                'Приватные заметки прямо на полях кода — ноль мусора в Git.',
                'Нажми ПКМ по строке или «+» на поле, чтобы добавить Markdown-заметку.',
                'Добавляешь код выше? Заметка сама съезжает за строкой — хранится локально в .workshop.',
                'Плюс Pro Explorer со сбором локальных импортов на 10+ языках — chronexplorer.dev.'
            ],
            'zh-cn': [
                '代码行旁的私有页边笔记——零 Git 差异污染。',
                '右键任意代码行或点击左侧加号即可添加私有 Markdown 笔记。',
                '在上方插入代码？笔记自动跟随行号移动，本地存储在 .workshop。',
                '还有支持 10+ 语言的 Pro Explorer 依赖收集——免费获取：chronexplorer.dev。'
            ],
            ja: [
                'コード行に直接残せるプライベート余白メモ — Git を一切汚しません。',
                '行を右クリックまたはガターの「+」から Markdown メモを追加。',
                '上の行を編集してもメモが自動で追従し、.workshop にローカル保存されます。',
                '10 言語以上対応の Pro Explorer 依存リンク収集も搭載 — chronexplorer.dev。'
            ],
            hi: [
                'कोड लाइनों पर प्राइवेट मार्जिन नोट्स — ज़ीरो Git शोर।',
                'किसी भी लाइन पर राइट-क्लिक करें या गटर में + दबाकर Markdown नोट जोड़ें।',
                'ऊपर कोड जोड़ें? नोट्स अपने आप शिफ्ट हो जाते हैं और .workshop में सेव रहते हैं।',
                'साथ में 10+ भाषाओं के लिए Pro Explorer Collect Links — chronexplorer.dev पर मुफ़्त।'
            ],
            fr: [
                'Des notes de marge privées sur vos lignes de code — zéro bruit dans Git.',
                'Clic droit ou bouton + dans la marge pour attacher une note Markdown.',
                'Ajoutez du code au-dessus : les notes suivent automatiquement dans .workshop.',
                'Plus Pro Explorer Collect Links pour 10+ langages — gratuit sur chronexplorer.dev.'
            ],
            de: [
                'Private Randnotizen direkt an Codezeilen — null Git-Rauschen.',
                'Rechtsklick auf eine Zeile oder + im Rand für eine private Markdown-Notiz.',
                'Code darüber einfügen? Notizen wandern automatisch mit — gespeichert in .workshop.',
                'Plus Pro Explorer Collect Links für 10+ Sprachen — kostenlos auf chronexplorer.dev.'
            ],
            es: [
                'Notas al margen privadas en líneas de código — cero ruido en Git.',
                'Clic derecho o + en el margen para añadir una nota Markdown privada.',
                '¿Editas arriba? Las notas se desplazan automáticamente y viven en .workshop.',
                'Además de Pro Explorer Collect Links para 10+ lenguajes — chronexplorer.dev.'
            ],
            'pt-br': [
                'Notas de margem privadas nas linhas de código — zero ruído no Git.',
                'Clique com o botão direito ou no + da margem para criar uma nota Markdown.',
                'Editou acima? As notas acompanham automaticamente e ficam salvas em .workshop.',
                'E Pro Explorer Collect Links para 10+ linguagens — grátis em chronexplorer.dev.'
            ],
            it: [
                'Note a margine private sulle righe di codice — zero rumore in Git.',
                'Clic destro o + nel margine per allegare una nota Markdown privata.',
                'Modifichi sopra? Le note si spostano automaticamente e restano in .workshop.',
                'Più Pro Explorer Collect Links per 10+ linguaggi — gratis su chronexplorer.dev.'
            ]
        }
    }
};

function buildSrt(timings, lines) {
    return timings.map((t, i) => `${i + 1}\n${t[0]} --> ${t[1]}\n${lines[i] || ''}\n`).join('\n');
}

for (const [vid, cfg] of Object.entries(SUB_DATA)) {
    const dir = path.join(SUBS_DIR, vid);
    fs.mkdirSync(dir, { recursive: true });
    for (const lang of LANGS) {
        const srt = buildSrt(cfg.timings, cfg.lines[lang] || cfg.lines.en);
        fs.writeFileSync(path.join(dir, `${vid}.${lang}.srt`), srt, 'utf8');
    }
}

const guide = `# Chronex YouTube Upload Pack (v0.0.8)

All rendered videos are in:
- **16:9 Full HD (1920×1080):** \`E:\\chronex_youtube\\16x9\\\`
- **9:16 YouTube Shorts (1080×1920):** \`E:\\chronex_youtube\\shorts\\\`
- **10-Language Subtitles (.srt):** \`E:\\chronex_youtube\\subtitles\\<video_id>\\\`
- **QA Keyframe Sheets:** \`E:\\chronex_youtube\\previews\\\`

## Common Description Footer (paste under every video)
\`\`\`text
⏳ Chronex — What VS Code's built-in Timeline should have been in the AI era.
100% local · Zero telemetry · Never touches .git · Free forever for personal use.

🔗 Website & Interactive Demos: https://chronexplorer.dev
⚡ 1-Prompt AI Agent Setup: https://chronexplorer.dev/setup.md
📦 VS Code Marketplace: https://marketplace.visualstudio.com/items?itemName=fishan.chronex
🧩 Open VSX (Cursor / Windsurf): https://open-vsx.org/extension/fishan/chronex
💻 GitHub: https://github.com/fishan/chronex
🧠 Agent Skill: npx skills add fishan/chronex
\`\`\`

## Recommended Upload Order & Titles

1. **\`01_token_savings_context_health\`** *(Upload first — strongest viral hook!)*
   - **Title:** \`Why Your AI Agent Gets Dumb After 10 Messages (And the 1-Prompt Fix)\`
   - **Tags:** \`vscode, cursor, claude code, mcp, ai coding, vibe coding, context window, token savings, chronex\`

2. **\`02_ai_safety_net_rollback\`**
   - **Title:** \`AI Agent Broke Your App? 1-Click Local Time Machine Rollback (No Git!)\`
   - **Tags:** \`vscode, ai coding, vibe coding, rollback, time machine, cursor, claude code, chronex\`

3. **\`03_fearless_tracks_experiments\`**
   - **Title:** \`Test Wild AI Ideas Without Ever Touching Git (Isolated Tracks)\`
   - **Tags:** \`vscode, git stash, branching, vibe coding, ai coding, chronex\`

4. **\`04_one_prompt_setup\`**
   - **Title:** \`Give Claude Code / Cursor a Time Machine in 10 Seconds (1 Prompt)\`
   - **Tags:** \`mcp server, claude code, cursor, antigravity, agent skills, chronex\`

5. **\`05_timeline_replacement_diff\`**
   - **Title:** \`What VS Code's Built-in Timeline Should Have Been (3-Mode Monaco Diff)\`
   - **Tags:** \`vscode timeline, local history, monaco diff, vscode extension, chronex\`

6. **\`06_margin_notes_and_workshop\`**
   - **Title:** \`Private Notes Directly on Code Lines (Zero Git Noise) + Collect Links\`
   - **Tags:** \`vscode notes, margin notes, vscode explorer, developer productivity, chronex\`
`;

fs.writeFileSync(path.join(OUT_ROOT, 'YOUTUBE_UPLOAD_GUIDE.md'), guide, 'utf8');
console.log('[Subs] Generated 60 SRT subtitle files (6 videos x 10 languages) + YOUTUBE_UPLOAD_GUIDE.md in', OUT_ROOT);
