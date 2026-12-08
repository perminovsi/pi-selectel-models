# Selectel для pi

Расширение для [pi](https://pi.dev), которое подключает Selectel AI Gateway как провайдер `selectel`. Аналог плагина для OpenCode [opencode-selectel-models](https://github.com/perminovsi/opencode-selectel-models): каталог моделей и цены берутся из Selectel, reasoning-уровни из models.dev.

## Что делает

- Один провайдер `selectel`, один вход: `/login selectel` или переменная `SELECTEL_API_KEY`.
- Модели берутся из `https://api.selectel.ru/aig/v1/models`. Модели без текстового вывода (изображения, видео) пропускаются.
- OpenAI-совместимые модели работают через `openai-completions` на `https://api.selectel.ru/aig/v1`.
- Anthropic-модели (`anthropic/*`) работают через `anthropic-messages` на `https://api.selectel.ru/aig`: Anthropic SDK сам добавляет `/v1/messages`. Если Selectel объявляет короткий алиас вида `claude-sonnet-4-5`, модель получает его как ID.
- Цены из каталога переводятся в цену за миллион токенов, валюта та же, что у Selectel.
- Уровни reasoning берутся из `https://models.dev/api.json` (данные OpenRouter): `reasoning_options` переводится в `thinkingLevelMap`. Уровень `off` передаётся как `reasoning_effort: none` (и для effort-, и для toggle-моделей): без этого поля toggle-модели рассуждают по умолчанию. Для Anthropic `off` не трогается.
- Каталог обновляется при старте сессии и затем каждые 6 часов. Если успешного обновления не было больше суток (или его не было вовсе), после каждой попытки показывается предупреждение с причиной, а `/selectel-models-status` содержит ту же строку. Ответы кэшируются в `~/.pi/agent/selectel-models/cache.json`. Если Selectel отклоняет ключ (401/403), список моделей очищается, чтобы не показывать модели прежнего аккаунта. Если models.dev недоступен, каталог перезапрашивается при следующем старте, пока reasoning-уровни не загружены.

## Установка

```sh
pi install git:github.com/perminovsi/pi-selectel-models
```

Pi клонирует ветку `main` в `~/.pi/agent/git/` и записывает пакет в `~/.pi/agent/settings.json`. Чтобы получить свежие изменения, выполните `pi update --extensions`.

## Подключение

В pi выполните `/login selectel` и введите API-ключ, либо задайте переменную окружения:

```sh
export SELECTEL_API_KEY=...
pi
```

## Команды

- `/selectel-models-update` — принудительно обновить каталог и reasoning-метаданные.
- `/selectel-models-status` — показать число моделей, время обновления, пропущенные записи и ошибки.

## Разработка

```sh
npm test
npm run typecheck
```

## Ограничения

- Проверено на живом Selectel: каталог (395 текстовых записей, 335 chat-моделей), полный цикл плагина (кэш, повторный старт без запросов, отказ по неверному ключу), OpenAI-совместимый маршрут (effort-модели с `none`, toggle-модели, `reasoning_effort` `none`/`high`) и Anthropic-маршрут (`claude-haiku-5-5`, thinking off/high). Не проверено: другие Claude-модели с adaptive thinking и модели с `budget_tokens`.
- models.dev берётся через JSON-API, а не архивом GitHub, как в [opencode-плагине](https://github.com/perminovsi/opencode-selectel-models). Данные те же.
- Опций `autoRefresh`, `refreshIntervalMs` и `metadataAliases` нет: интервал фиксирован 6 часов, соответствия ID в коде.
- Кэш содержит SHA-256 от ключа (сам ключ не сохраняется). Не коммитьте каталог `~/.pi/agent/selectel-models/`.
