# Local Ollama Coder (VS Code Extension)

Локальное VS Code расширение в стиле Copilot Chat для работы с моделями Ollama.

## Что реализовано сейчас

- Sidebar чат на React (Webview)
- Выбор локальной модели Ollama
- Streaming ответов
- Markdown рендеринг и подсветка кода
- Команды:
  - Ask AI about this file
  - Explain selection
  - Refactor this code
  - Generate code
- Интеграция AI в IDE:
  - CodeLens над функциями: `Ask AI`, `Refactor`, `Explain`
  - AI Hover provider: explanation при наведении
  - Context menu actions: `Explain with AI`, `Fix with AI`, `Refactor with AI`
  - быстрые actions через `vscode.commands`
- Inline вставка/замена в активном редакторе
- Inline UX как Copilot для код-правок:
  - блок `old code -> new code` прямо в чате
  - кнопки **Apply** / **Reject**
  - `Apply` делает точечную замену в активном редакторе
- Multi-file edits через JSON блок `edits`
- Agent tools: `readFile`, `writeFile`, `searchCode`
- Строгий schema-based tools формат:
  - у каждого tool есть `name`, `description`, `parameters` (JSON schema)
  - модель вызывает tool только строгим JSON:
    - `{"tool":"readFile","arguments":{"path":"src/app.ts"}}`
  - валидация аргументов перед выполнением
  - retry, если tool не найден
  - fallback при невалидном tool call
- Двухфазная агентная архитектура:
  - Phase 1: Planning (LLM строит JSON-план)
  - Phase 2: Execution (LLM выполняет шаги по очереди)
  - tools вызываются по мере выполнения шагов
  - fallback на упрощенный план, если planner вернул невалидный ответ
- Итеративный agent loop для tool calls:
  - модель вызывается в цикле
  - если есть tool call, tool выполняется и результат возвращается модели
  - если tool call нет, цикл завершается и формируется финальный ответ
  - защита от бесконечного цикла через лимит итераций
- Контекст диалога (memory):
  - каждый запрос отправляется как `messages` в Ollama Chat API
  - формат: `system + history(last N) + current prompt`
  - благодаря этому модель не забывает предыдущие шаги диалога
- Self-reflection layer:
  - после генерации выполняется один дополнительный review-проход
  - проверяются корректность кода, риск поломки проекта и логические ошибки
  - при проблемах ответ автоматически улучшается
  - fallback: если reflection не дал улучшения, остается исходный ответ
- Умный context building:
  - авто-контекст из редактора (по приоритету):
    - выделение (максимальный приоритет)
    - функция под курсором
    - открытый файл
  - chunking контента (около 1000-2000 токенов)
  - жесткий лимит контекста 10k-20k токенов
  - relevance scoring (current/recent/import/similar name)
  - выбор top-5 релевантных файлов
  - smart truncation при переполнении
  - ленивая загрузка файлов (контент читается только для top-кандидатов)
- Semantic Search (embeddings):
  - файлы разбиваются на чанки
  - для чанков вычисляются и сохраняются embeddings
  - для запроса строится embedding
  - релевантность считается через cosine similarity
  - при индексации показывается progress-bar в VS Code (RAG indexing)
- Incremental context caching:
  - ContextCache хранит `files`, `chunks`, `embeddings`
  - если файл уже в кэше и не изменился, повторного чтения нет
  - если chunk уже использовался, переиспользуется token metadata и приоритет
  - embeddings переиспользуются между запросами
  - добавляются только новые релевантные данные
  - ограничение памяти + LRU eviction

## Требования

- VS Code 1.90+
- Node.js 18+
- Ollama, запущенный локально

## Установка и запуск

1. Установить зависимости:

```bash
npm install
```

2. Собрать проект:

```bash
npm run build
```

3. Открыть папку проекта в VS Code и нажать `F5`.

4. В Extension Development Host открыть панель **Local Agent** в activity bar.

## Настройка Ollama

Пример:

```bash
ollama serve
ollama pull qwen2.5-coder:7b
ollama pull nomic-embed-text
```

Пример `settings.json`:

```json
{
  "localAgent.ollamaBaseUrl": "http://localhost:11434",
  "localAgent.defaultModel": "qwen2.5-coder:7b",
  "localAgent.temperature": 0.2,
  "localAgent.maxContextTokens": 12000,
  "localAgent.embeddingModel": "nomic-embed-text"
}
```

Примечание: `localAgent.maxContextTokens` ограничен диапазоном 10000-20000.

## Multi-file edits

Ассистент может вернуть блок:

```json
{
  "edits": [
    {
      "path": "src/example.ts",
      "content": "// full file content"
    }
  ]
}
```

Нажми **Apply file edits** под ответом ассистента.

## Inline edits (old -> new)

Если ассистент предлагает локальную правку, в чате показывается inline-блок:

- `Old code`
- `New code`
- **Apply** / **Reject**

Логика **Apply**:

- если есть выделение и оно совпадает с `old code`, заменяется выделение
- иначе ищется первое совпадение `old code` в текущем документе
- fallback: вставка `new code` в позицию курсора

## Safety для file edits

Когда LLM предлагает "переписать файл", применяется безопасный процесс:

- сначала показывается diff preview для каждого файла
- затем запрашивается подтверждение (**Apply** / **Reject**)
- изменения применяются только после явного подтверждения
- перед записью создается backup исходных файлов в `.local-agent/backups/<timestamp>/`

## Agent loop (tool calls)

Внутри `AgentRunner` используется цикл принятия решений:

```text
while (true) {
  model -> tool plan

  if (есть tool call) {
    выполнить tool
    вернуть tool result в модель
  } else {
    break
  }
}
```

В текущей реализации добавлен safeguard: ограничение на количество tool-итераций,
после чего раннер принудительно переходит к генерации финального ответа.

## Strict Tool Calling (JSON Schema)

Каждый tool описан схемой:

```json
{
  "name": "readFile",
  "description": "Read file content from workspace using relative path.",
  "parameters": {
    "type": "object",
    "properties": {
      "path": { "type": "string" }
    },
    "required": ["path"]
  }
}
```

Формат tool вызова от модели:

```json
{
  "tool": "readFile",
  "arguments": {
    "path": "src/app.ts"
  }
}
```

Валидация и safety:

- если `arguments` невалидны, tool не выполняется и модель получает ошибку
- если `tool` не найден, раннер запрашивает исправленный вызов (retry)
- если исправить не удалось, раннер использует fallback и продолжает шаг без tool

## Planning -> Execution

`AgentRunner` работает в двух фазах:

1. Planning:
  - модель получает planner prompt
  - должна вернуть JSON:

```json
{
  "plan": ["step 1", "step 2", "step 3"]
}
```

2. Execution:
  - шаги выполняются по очереди
  - на каждом шаге модель может вызвать tools
  - результаты tools возвращаются в следующий проход модели

Safeguards:

- максимум 8 шагов плана
- максимум 6 tool-итераций на шаг
- fallback-план, если planner вернул плохой/невалидный JSON
- streaming финального ответа сохраняется

## Self-Reflection (generate -> reflect -> improve)

Финальный ответ формируется в 3 шага:

1. `generate`: модель строит черновой ответ
2. `reflect`: второй проход проверяет качество ответа
3. `improve`: при найденных проблемах возвращается улучшенная версия

Ограничения:

- не более 1 дополнительного LLM-прохода
- если reflection невалиден или не улучшил ответ, используется исходный черновик
- streaming UX сохраняется для финального ответа

## Диалоговая память

Для каждого запроса раннер формирует сообщения в виде:

```text
messages = [
  system,
  ...history(last N),
  current prompt
]
```

`history(last N)` берется из последних сообщений диалога, поэтому следующие ответы
учитывают прошлый контекст и модель не начинает каждый ответ "с нуля".

## Авто-контекст из редактора

Контекст для запроса формируется автоматически и добавляется в приоритетном порядке:

1. Выделение (`selection`) если есть
2. Функция/метод под курсором (через Document Symbols)
3. Открытый файл

Затем добираются наиболее релевантные chunks из остальных файлов по скорингу.

## Incremental Context Cache

Для ускорения повторных запросов используется `ContextCache`:

- `files`: кэш уже загруженных файлов (с проверкой `mtime`)
- `chunks`: кэш чанков и их token metadata
- `embeddings`: кэш embedding-векторов для chunks и запросов

Поведение:

- если файл уже был в контексте и не изменился, чтение с диска пропускается
- если chunk уже использовался, он переиспользуется и может получить boost в ранжировании
- в контекст добавляются только новые релевантные данные

Ограничения памяти:

- для всех трех слоев кэша задан max size
- применяется LRU eviction стратегия

## Архитектура и точки расширения

- Entry point extension: `src/extension.ts`
- Sidebar provider: `src/panel/ChatViewProvider.ts`
- Agent orchestration: `src/services/AgentRunner.ts`
- Context builder: `src/services/ContextBuilder.ts`
- Ollama API service: `src/services/OllamaService.ts`
- Workspace scanner: `src/services/WorkspaceScanner.ts`
- Tool system: `src/services/ToolSystem.ts`
- Semantic index (для дальнейшего расширения embeddings): `src/services/SemanticIndex.ts`

## Команды разработки

```bash
npm run build
npm run watch
npm run typecheck
```
