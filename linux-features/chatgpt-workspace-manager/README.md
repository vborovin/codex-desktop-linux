# Workspace Manager

W01 - ядро Work Status Protocol v1. [Дизайн W01-W08](../../docs/community-plus/workspace-manager-design.md).

Модуль пока внутренний, выключен по умолчанию, без runtime entrypoints. Включение не добавляет интерфейс, IPC, сеть или отправку сообщений. Снимать internal только после подключения принятого UI.

- status-catalog.js - встроенные категории и пользовательский каталог custom.<slug>. Все действия описательные, automatic=false. Изменяемые шаблоны и наследование относятся к W03-W05.
- work-status.js - строгий разбор полного видимого ответа ассистента. parseWorkStatus({text,role:"assistant",visible:true,complete:true,truncated:false},{catalog}) возвращает kind, reason, status, parserVersion, record и range. Флаги устанавливает доверенный вызывающий адаптер. complete не подтверждает успешность генерации и не дает права на живое действие.
- range - полуоткрытый диапазон UTF-16 в тексте после нормализации CRLF. stripWorkStatus удаляет валидный финальный блок только из локальной текстовой проекции, не изменяет исходные данные.
- createProjectInstructions(catalog) - строка инструкции для ручного копирования в настройки проекта.

Канонический блок: тройные обратные кавычки без отступа, точный info string work-status-v1, перед ним пустая строка (либо начало ответа), точная закрывающая строка, затем только пробельные символы. Все пять полей обязательны. JSON плоский, повторные ключи запрещены после декодирования. Лимиты 4096 байт блока и 8 МиБ полного ответа. Одинокий CR не поддерживается. Консервативный сканер пропускает обычные и вложенные fences, цитаты, HTML; это не полный CommonMark parser. Неоднозначные документы могут остаться без классификации. Не извлекаем WSP из DOM, рендеренного HTML, инструментов, скрытого текста или произвольного объекта сообщения.

Проверка: `node --test linux-features/chatgpt-workspace-manager/work-status.test.js`. Существующий scripts/ci/run-node-checks.sh находит тест автоматически.

Следующий этап W02: выбор актуальной реплики из проверенного дерева и раздельное состояние transport/freshness. До этого входные флаги используются только в модульных тестах и доверенном коде, не из renderer. WSP не является разрешением на сборку, тесты, запуск или отправку.


## W02 - Проекция состояния чатов

conversation-state.js использует validateTree/visibleMessage из локальной истории и выбирает только один видимый assistant после последнего user на активной ветке. Не склеивает разные сообщения, не читает tool/analysis, не переносит прежний статус на новый user turn. Полные текстовые parts разделяются двумя переводами строки как в viewer. Нетекстовые parts без поддержанного fallback не классифицируются. При наличии обычного текста и отличающегося fallbackMarkdownVersion=1 ответ остается unclassified. Ключ ответа учитывает владельца, чат, проект, ветку, user/assistant ID и digest нормализованного текста; повторное чтение того же снимка не меняет его.

archive-reader.js - read-only адаптер над ArchiveStore.viewerIndex/viewerSnapshotEntry. Создается в доверенном коде, guard проверяется до/после операций, identity фиксируется. list({offset,limit,revision}) возвращает максимум 50 метаданных, без чтения полных чатов. Следующая страница требует revision. read({key,canonicalSha256}) читает один выбранный снимок, проверяет фактические канонические байты и внутреннюю целостность; при гонке с записью возвращает STALE_SNAPSHOT, без автоматического восстановления/перезаписи. Данные не дублируются. Лимит каталога 10000 записей. Сортировка по ключу, пользовательская сортировка будет в W03/W04. Пока не подключено к renderer или worker приложения.

ArchiveStore.viewerSnapshotEntry добавляет digest реальных байтов к проверенному snapshot. Прежний viewerSnapshot совместим. Новые снимки могут содержать streamStatus=COMPLETE/FAILURE из существующего чтения stream_status. Старые снимки без поля валидны. Архивный streamStatus не связан атомарно с конкретной репликой, поэтому transport архивной проекции всегда unknown, freshness=archive_only. FAILURE оставляет semantic=unclassified с причиной ARCHIVE_STREAM_FAILURE. COMPLETE не доказывает успешный turn. У старых снимков причина окончания неизвестна.

projectObservation - чистый контракт будущего доверенного live-адаптера с явными transport, branchHeadId, messageId, textComplete, eligible, temporary, completeness и observedAt. Классификация только для completed и совпадающего актуального ответа. Даже такой вход имеет freshness=observed, actionable=false. Реальное live_verified, подписки на штатный lifecycle, автоматические события, интеграция W03 и любые действия с чатами пока отсутствуют. Не добавлен сетевой опрос и не изменены правила получения облачной истории.

Проверки: `node --test linux-features/chatgpt-workspace-manager/conversation-state.test.js linux-features/chatgpt-workspace-manager/archive-reader.test.js`. Fixtures синтетические, основаны на существующем формате archive-model. Тест реальной ФС обязателен для приемки. W02 archive projection завершена, live lifecycle остается gated до проверки upstream.
