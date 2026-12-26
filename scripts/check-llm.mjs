#!/usr/bin/env node
/**
 * Проверка подключения LLM до деплоя (читает .dev.vars через npm-скрипты):
 *   npm run llm:check                      — текстовый запрос к выбранной модели
 *   npm run llm:check -- --list-models     — бесплатные модели с поддержкой изображений
 *   npm run llm:check -- --image photo.jpg — запрос с изображением (data URL)
 *   npm run llm:check -- --model <id>      — разовая проверка другой модели (без правки .dev.vars)
 *
 * Поддерживаются LLM_PROVIDER=openrouter и openai-compatible.
 * Нативный GigaChat (OAuth + /files) проверяется через бота.
 * Ключ не печатается.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_OPENROUTER_MODEL = "qwen/qwen2.5-vl-72b-instruct:free";
const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function fail(message, code = 1) {
  console.error(`[llm] ${message}`);
  process.exit(code);
}

function env(name) {
  return (process.env[name] ?? "").trim();
}

function isUnset(value) {
  return !value || /^CHANGE_ME/i.test(value);
}

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function shorten(text, max = 400) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const args = process.argv.slice(2);
const listModelsOnly = args.includes("--list-models");
const imageIndex = args.indexOf("--image");
if (imageIndex !== -1 && !args[imageIndex + 1]) {
  fail("После --image укажите путь к файлу изображения.");
}
const modelIndex = args.indexOf("--model");
if (modelIndex !== -1 && !args[modelIndex + 1]) {
  fail("После --model укажите идентификатор модели.");
}

const provider = (env("LLM_PROVIDER") || "openrouter").toLowerCase();
if (provider === "gigachat") {
  fail(
    "LLM_PROVIDER=gigachat: нативный адаптер использует OAuth и загрузку в /files. Проверьте его через бота; для HTTP-проверки выберите openai-compatible.",
    2,
  );
}
if (provider !== "openrouter" && provider !== "openai-compatible") {
  fail(`Неизвестный LLM_PROVIDER="${provider}". Допустимо: openrouter | openai-compatible | gigachat.`);
}

const defaultBase = provider === "openrouter" ? DEFAULT_OPENROUTER_BASE_URL : "";
const baseUrl = trimTrailingSlash(env("LLM_BASE_URL") || defaultBase);
if (!baseUrl) {
  fail("Для LLM_PROVIDER=openai-compatible задайте LLM_BASE_URL (например, https://host/v1).");
}
if (!/^https?:\/\//i.test(baseUrl)) {
  fail("LLM_BASE_URL должен начинаться с http:// или https://.");
}

const modelOverride = modelIndex !== -1 ? args[modelIndex + 1].trim() : "";
const model = modelOverride || env("LLM_MODEL") || (provider === "openrouter" ? DEFAULT_OPENROUTER_MODEL : "");
if (!model && !listModelsOnly) {
  fail("Задайте LLM_MODEL (для openai-compatible обязательно).");
}

const apiKey = env("LLM_API_KEY");
const rawTimeout = Number(env("LLM_TIMEOUT_MS") || "25000");
const timeoutMs = Number.isFinite(rawTimeout)
  ? Math.min(Math.max(Math.round(rawTimeout), 100), 60_000)
  : 25_000;

async function request(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    return { response, text, elapsedMs: Date.now() - started };
  } catch (error) {
    const cause = error?.cause?.code || error?.cause?.message || "";
    const reason =
      error?.name === "AbortError"
        ? `таймаут ${timeoutMs} мс`
        : [error?.message, cause].filter(Boolean).join(" / ") || String(error);
    fail(`Сетевая ошибка (${url}): ${reason}. Проверьте интернет, LLM_BASE_URL и таймаут.`);
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(required) {
  const headers = { Accept: "application/json", "X-Title": "Beancount AI Assistant" };
  if (!isUnset(apiKey)) {
    headers.Authorization = `Bearer ${apiKey}`;
  } else if (required) {
    fail("Не задан LLM_API_KEY (или остался плейсхолдер CHANGE_ME_*). Укажите ключ в .dev.vars.");
  }
  return headers;
}

function explainStatus(status) {
  if (status === 400) return "запрос отклонён: проверьте LLM_MODEL и параметры";
  if (status === 401) return "неверный или отозванный LLM_API_KEY";
  if (status === 402) return "недостаточно средств или выбрана платная модель";
  if (status === 403) return "доступ запрещён: проверьте настройки приватности OpenRouter/провайдера и регион";
  if (status === 404) {
    return "модель или endpoint не найдены: проверьте LLM_MODEL и LLM_BASE_URL, список моделей: --list-models";
  }
  if (status === 429) {
    return "превышен лимит запросов (у бесплатных моделей OpenRouter — в минуту/день); подождите и повторите";
  }
  if (status >= 500) return "ошибка на стороне провайдера, повторите позже";
  return "неожиданный HTTP-статус";
}

// --- Режим 1: список бесплатных моделей с поддержкой изображений ---
if (listModelsOnly) {
  console.log(`[llm] Провайдер: ${provider}; база: ${baseUrl}`);
  const { response, text } = await request(`${baseUrl}/models`, {
    method: "GET",
    headers: authHeaders(provider !== "openrouter"),
  });
  if (!response.ok) {
    const payload = parseJson(text);
    const detail = payload?.error?.message || payload?.message || shorten(text, 200);
    fail(
      `GET ${baseUrl}/models → HTTP ${response.status}: ${explainStatus(response.status)}${detail ? ` (${detail})` : ""}`,
    );
  }
  const payload = parseJson(text);
  if (!Array.isArray(payload?.data)) {
    fail(`Ответ ${baseUrl}/models не содержит массива data (проверьте LLM_BASE_URL).`);
  }

  const supportsImage = (entry) => {
    const modalities = entry?.architecture?.input_modalities;
    if (Array.isArray(modalities) && modalities.includes("image")) return true;
    return /image/i.test(String(entry?.architecture?.modality ?? ""));
  };
  const isFree = (entry) => provider !== "openrouter" || String(entry?.id ?? "").endsWith(":free");
  const rows = payload.data.filter((entry) => isFree(entry) && supportsImage(entry));

  if (rows.length === 0) {
    fail(
      provider === "openrouter"
        ? "Бесплатных моделей с поддержкой изображений не найдено. Откройте https://openrouter.ai/models и проверьте фильтры Free + Image."
        : "Провайдер не вернул моделей с поддержкой изображений.",
    );
  }

  console.log(
    `[llm] Найдено моделей: ${rows.length}${provider === "openrouter" ? " (бесплатные, input включает image)" : " (input включает image)"}`,
  );
  for (const entry of rows) {
    const context = entry?.context_length ? `, контекст ${entry.context_length}` : "";
    console.log(`  ${entry.id}${context}`);
  }
  console.log(
    "[llm] Выберите id с поддержкой изображений и укажите его в LLM_MODEL: в .dev.vars (локально) и в wrangler.toml → [vars] (для деплоя).",
  );
  process.exit(0);
}

// --- Режим 2: текстовый запрос или запрос с изображением ---
const headers = { ...authHeaders(true), "Content-Type": "application/json" };
let userContent = 'Верни ровно JSON без пояснений: {"ok":true}';
let mode = "текст";

if (imageIndex !== -1) {
  const imagePath = args[imageIndex + 1];
  const extension = path.extname(imagePath).toLowerCase();
  const mime = MIME_BY_EXT[extension];
  if (!mime) {
    fail(`Неподдерживаемое расширение "${extension || "(нет)"}". Используйте .jpg, .jpeg, .png, .webp или .gif.`);
  }
  let info;
  try {
    info = await stat(imagePath);
  } catch {
    fail(`Файл изображения не найден: ${imagePath}`);
  }
  const maxImageMb = Number(env("MAX_IMAGE_MB") || "8") || 8;
  if (info.size > maxImageMb * 1024 * 1024) {
    fail(`Файл ${imagePath} больше MAX_IMAGE_MB=${maxImageMb} МБ.`);
  }
  if (info.size === 0) {
    fail(`Файл ${imagePath} пуст.`);
  }
  const base64 = (await readFile(imagePath)).toString("base64");
  userContent = [
    { type: "text", text: "Опиши, что изображено на картинке, одним коротким предложением." },
    { type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } },
  ];
  mode = `изображение (${path.basename(imagePath)}, ${(info.size / 1024).toFixed(0)} КБ)`;
}

console.log(`[llm] Провайдер: ${provider}; база: ${baseUrl}; модель: ${model}; проверка: ${mode}`);
const { response, text, elapsedMs } = await request(`${baseUrl}/chat/completions`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    model,
    messages: [
      { role: "system", content: "Ты помощник для проверки подключения. Отвечай максимально кратко." },
      { role: "user", content: userContent },
    ],
    temperature: 0,
    max_tokens: 200,
    stream: false,
  }),
});

const payload = parseJson(text);
if (!response.ok) {
  const detail = payload?.error?.message || payload?.message || shorten(text, 300);
  fail(
    `POST ${baseUrl}/chat/completions → HTTP ${response.status}: ${explainStatus(response.status)}${detail ? ` (${detail})` : ""}`,
  );
}
if (payload?.error) {
  fail(`Провайдер вернул ошибку: ${payload.error.message || JSON.stringify(payload.error)}`);
}

const message = payload?.choices?.[0]?.message;
let content = message?.content;
if (Array.isArray(content)) {
  content = content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("");
}
content = String(content ?? "").trim();
if (!content) {
  const hint = message?.reasoning ? " Модель вернула только reasoning." : "";
  fail(
    `HTTP ${response.status}, но пустой content: модель не подходит для извлечения JSON или не выполнила запрос.${hint} Выберите другую модель (--list-models).`,
  );
}

console.log(
  `[llm] OK: HTTP ${response.status}, ${elapsedMs} мс${payload?.model ? `, модель ответа: ${payload.model}` : ""}`,
);
console.log(`[llm] Ответ: ${shorten(content, 500)}`);
