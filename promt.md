Ты — senior software engineer с опытом разработки VS Code extensions, AI tooling и LLM integrations.

Твоя задача: создать ПОЛНОЕ production-ready VS Code расширение, аналогичное GitHub Copilot Chat, но работающее с локальными моделями через Ollama API.

## 🎯 ЦЕЛЬ
Расширение должно позволять:
- открыть чат внутри VS Code (sidebar)
- писать вопросы как в Copilot Chat
- выбирать локальную модель (например qwen2.5-coder)
- получать ответы с учётом текущего проекта
- редактировать код прямо из чата
- работать с несколькими файлами

---

## ⚙️ ТРЕБОВАНИЯ

### 1. Архитектура
Используй:
- TypeScript
- VS Code Extension API
- Webview (React UI)
- Node.js backend внутри extension

Раздели код на:
- extension (backend)
- webview (frontend)
- services (LLM, file access)
- utils

---

### 2. UI (как Copilot Chat)

Сделай sidebar panel:
- чат (история сообщений)
- поле ввода
- кнопка отправки
- dropdown выбора модели

Поддержка:
- streaming ответов
- markdown rendering
- подсветка кода

Используй React + минимальный UI (без лишних библиотек)

---

### 3. Подключение к локальной модели

Используй Ollama API:

POST http://localhost:11434/api/generate

Добавь поддержку:
- выбора модели (например qwen2.5-coder, mistral и т.д.)
- streaming ответа
- параметров temperature

---

### 4. Контекст проекта (ОЧЕНЬ ВАЖНО)

Реализуй:

✅ чтение workspace:
- все файлы (.ts, .js, .py, .go)
- игнор node_modules, .git

✅ получение:
- текущего файла
- выделенного текста

✅ smart context:
- не отправлять весь проект
- ограничивать размер (например 20k токенов)
- выбирать релевантные файлы

---

### 5. Команды (как Copilot)

Добавь команды:

1. "Ask AI about this file"
2. "Explain selection"
3. "Refactor this code"
4. "Generate code"

Используй:
vscode.commands.registerCommand

---

### 6. Inline редактирование

Реализуй:
- замена выделенного текста
- вставка результата в файл

через:

editor.edit()

---

### 7. Система чата

Сообщения:
- user
- assistant
- system

Храни:
- историю диалога
- контекст

---

### 8. Streaming

Реализуй streaming ответа:
- показывать текст постепенно
- UX как у ChatGPT

---

### 9. Структура проекта

Сгенерируй:

- package.json
- extension.ts
- webview React app
- ollama service
- context builder
- file reader

---

### 10. Дополнительно (уровень PRO)

Если можешь:

- добавь простую RAG систему:
  - разбивка файлов
  - поиск по ключевым словам
- добавь tool system:
  - readFile
  - writeFile
  - searchCode

---

## 📦 ВЫВОД

Сгенерируй:

1. Полную структуру проекта
2. Все файлы с кодом
3. инструкции по запуску:
   - npm install
   - npm run build
   - F5 для запуска extension
4. пример использования

---

## ❗ ВАЖНО

- код должен быть РАБОЧИМ
- не упрощай до псевдокода
- не пропускай файлы
- не делай заглушки
- пиши как production code

---

## 💡 EXTRA

Добавь комментарии в коде:
- где можно расширить функционал
- где подключать embeddings
- как добавить multi-agent систему

---
Улучши это расширение до уровня Cursor:
- добавь мультифайловое редактирование
- semantic search
- embeddings
- agent tools

Начни с структуры проекта, затем выведи ВСЕ файлы.
