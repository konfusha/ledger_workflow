#!/usr/bin/env node
/**
 * Регистрация / проверка / удаление Telegram Webhook.
 *
 * Использование (читает .dev.vars через npm-скрипты):
 *   npm run webhook:set     — POST setWebhook с secret_token
 *   npm run webhook:info    — POST getWebhookInfo
 *   npm run webhook:delete  — POST deleteWebhook
 *
 * Требуемые переменные: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET,
 * WEBHOOK_URL=https://<worker-host>/webhook.
 *
 * Если с этой машины недоступен api.telegram.org (сетевая ошибка / таймаут),
 * скрипт автоматически повторяет операцию через Worker:
 *   POST https://<worker-host>/admin/webhook/{set|info|delete}
 *   заголовок X-Admin-Secret: TELEGRAM_WEBHOOK_SECRET.
 * Worker сам вызывает Telegram Bot API из Cloudflare, а для set подставляет
 * свой origin + /webhook и secret_token из своего окружения.
 *
 * Токен, webhook-секрет и URL с токеном не печатаются в выводе.
 */
const action = process.argv.includes("--delete") ? "delete" : process.argv.includes("--info") ? "info" : "set";
const REQUEST_TIMEOUT_MS = 15_000;
const TELEGRAM_API_BASE = "https://api.telegram.org";

class WebhookError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "WebhookError";
    /** true — сбой транспорта (имеет смысл пробовать Worker-fallback). */
    this.network = options.network === true;
  }
}

/** Печатает ошибку вместе с cause (code, вложенные причины), не раскрывая URL запроса. */
function describeError(error) {
  const parts = [];
  const seen = new Set();

  function add(value, depth) {
    if (value === null || value === undefined || depth > 4) return;
    if (typeof value !== "object") {
      const text = String(value).trim();
      if (text && !parts.includes(text)) parts.push(text);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);

    const code = typeof value.code === "string" ? value.code : "";
    const message = typeof value.message === "string" ? value.message : "";
    const text = [code, message].filter(Boolean).join(" ").trim();
    if (text && !parts.includes(text)) parts.push(text);

    if (Array.isArray(value.errors)) {
      for (const nested of value.errors) add(nested, depth + 1);
    }
    if (value.cause !== undefined) add(value.cause, depth + 1);
  }

  add(error, 0);
  return parts.join(" | ") || String(error);
}

function required(name) {
  const value = (process.env[name] ?? "").trim();
  if (!value || /^CHANGE_ME/i.test(value)) {
    throw new WebhookError(`Не задана переменная ${name} (или остался плейсхолдер CHANGE_ME_*).`);
  }
  return value;
}

/** Один HTTP-запрос с таймаутом. Возвращает статус и разобранный JSON (если он есть). */
async function requestJson(url, { headers = {}, body } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut =
      typeof error === "object" && error !== null && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new WebhookError(
      `сетевая ошибка${timedOut ? ` (таймаут ${REQUEST_TIMEOUT_MS / 1000} с)` : ""}: ${describeError(error)}`,
      { network: true },
    );
  }

  let raw;
  try {
    raw = await response.text();
  } catch (error) {
    throw new WebhookError(`обрыв соединения при чтении ответа: ${describeError(error)}`, { network: true });
  }
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  return { response, data };
}

async function main() {
  const token = required("TELEGRAM_BOT_TOKEN");
  const secret = required("TELEGRAM_WEBHOOK_SECRET");
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
    throw new WebhookError("TELEGRAM_WEBHOOK_SECRET: нужно 16–256 символов A-Z, a-z, 0-9, _, -.");
  }

  const webhookUrl = required("WEBHOOK_URL");
  let parsedWebhookUrl;
  try {
    parsedWebhookUrl = new URL(webhookUrl);
  } catch {
    throw new WebhookError("WEBHOOK_URL: некорректный URL.");
  }
  if (
    parsedWebhookUrl.protocol !== "https:" ||
    parsedWebhookUrl.pathname !== "/webhook" ||
    parsedWebhookUrl.search ||
    parsedWebhookUrl.hash ||
    parsedWebhookUrl.username ||
    parsedWebhookUrl.password
  ) {
    throw new WebhookError("WEBHOOK_URL должен иметь вид https://<worker-host>/webhook (без query и параметров).");
  }
  const workerOrigin = parsedWebhookUrl.origin;

  async function callTelegram(method, payload) {
    const { response, data } = await requestJson(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
      body: JSON.stringify(payload),
    });
    if (!data || typeof data !== "object") {
      // HTML/пустой ответ вместо JSON обычно означает блокировку на стороне сети.
      throw new WebhookError(`Telegram вернул некорректный ответ (HTTP ${response.status})`, { network: true });
    }
    if (!response.ok || data.ok !== true) {
      const description =
        typeof data.description === "string" && data.description.trim()
          ? data.description.trim()
          : `HTTP ${response.status}`;
      throw new WebhookError(`Telegram отклонил ${method}: ${description}`, { network: false });
    }
    return data.result;
  }

  async function callWorkerViaAdmin(actionName) {
    const { response, data } = await requestJson(`${workerOrigin}/admin/webhook/${actionName}`, {
      headers: { "X-Admin-Secret": secret },
      body: "{}",
    });
    if (!data || typeof data !== "object") {
      throw new WebhookError(`Worker вернул некорректный ответ (HTTP ${response.status})`);
    }
    if (!response.ok || data.ok !== true) {
      if (response.status === 401) {
        throw new WebhookError(
          "Worker отклонил X-Admin-Secret (HTTP 401): проверьте, что TELEGRAM_WEBHOOK_SECRET в .dev.vars совпадает с секретом Worker'а",
        );
      }
      const details = [data.error, data.description]
        .filter((part) => typeof part === "string" && part.trim())
        .map((part) => part.trim())
        .join(": ");
      throw new WebhookError(`Worker вернул ошибку (HTTP ${response.status}): ${details || "без описания"}`);
    }
    return data.result;
  }

  function telegramMethodAndPayload() {
    if (action === "info") return ["getWebhookInfo", {}];
    if (action === "delete") return ["deleteWebhook", { drop_pending_updates: false }];
    return [
      "setWebhook",
      {
        url: webhookUrl,
        secret_token: secret,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false,
      },
    ];
  }

  /** Сначала напрямую в Telegram; при сетевой ошибке — через admin-эндпоинт Worker'а. */
  async function perform() {
    const [method, payload] = telegramMethodAndPayload();
    try {
      const result = await callTelegram(method, payload);
      return { result, via: "telegram" };
    } catch (error) {
      if (!(error instanceof WebhookError) || !error.network) throw error;
      console.error(`[webhook] Прямой вызов api.telegram.org не удался: ${describeError(error)}`);
      console.error(`[webhook] Пробую через Worker: ${workerOrigin}/admin/webhook/${action}`);
      try {
        const result = await callWorkerViaAdmin(action);
        return { result, via: "worker" };
      } catch (fallbackError) {
        throw new WebhookError(
          `не удалось выполнить ${action} ни напрямую, ни через Worker. Worker: ${describeError(fallbackError)}. Прямой вызов: ${describeError(error)}`,
        );
      }
    }
  }

  const { result, via } = await perform();
  const viaLabel = via === "worker" ? " (через Worker)" : "";

  if (action === "info") {
    if (via === "worker") console.error("[webhook] getWebhookInfo выполнен через Worker");
    console.log(JSON.stringify(result, null, 2));
  } else if (action === "delete") {
    console.log(`[webhook] deleteWebhook${viaLabel}: ${result ? "готово" : "не выполнено"}`);
  } else {
    console.log(`[webhook] setWebhook${viaLabel}: ${result ? "готово" : "не выполнено"} → ${webhookUrl}`);
  }
}

await main().catch((error) => {
  console.error(`[webhook] ${describeError(error)}`);
  process.exitCode = 1;
});
