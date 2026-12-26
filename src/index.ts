/**
 * Cloudflare Worker: Telegram Webhook → извлечение LLM → валидация → ветвление →
 * запись в ledger.beancount (GitHub) → аналитика.
 *
 * Роуты:
 *   POST /webhook                  — Telegram Update (message | callback_query), защищён secret token;
 *   POST /admin/webhook/set|info|delete — управление webhook через Worker (заголовок X-Admin-Secret);
 *   GET  /health                   — проверка живости без секретов.
 */
import {
  categoryCandidates,
  changeTransactionAmount,
  changeTransactionCategory,
  changeTransactionDate,
  changeTransactionNarration,
  changeTransactionPayee,
  formatBeancountTransaction,
  formatIncomeHeader,
  formatStatsHeader,
  parseAmountInput,
  parseDateInput,
  parseMonthlyIncomeStats,
  parseMonthlyStats,
  parseTransactionBlocks,
  resolveAccounts,
  typeLabel,
  validateExtraction,
  type CategoryCandidates,
  type TransactionBlock,
  type TransactionEditResult,
} from "./beancount";
import { buildMonthlyAdvice, formatSignedRub } from "./advice";
import { buildExpenseChartUrl } from "./chart";
import {
  ConfigError,
  categoryLabel,
  getCoreConfig,
  requireEnv,
  type CoreConfig,
  type Env,
} from "./config";
import {
  GitHubAuthError,
  GitHubClient,
  GitHubConflictError,
  GitHubError,
  appendLedgerTransaction,
  createPendingId,
  createPendingRecord,
  createPendingRecordFile,
  deleteLedgerTransaction,
  editLedgerTransaction,
  getGitHubConfig,
  getPendingRecord,
  readLedgerOrInitialize,
  savePendingRecord,
  type GitHubFile,
  type LedgerEditOutcome,
  type PendingRecord,
} from "./github";
import { extractTransaction, LlmError, type ExtractionResult } from "./llm";
import { errorSummary, logEvent } from "./logger";
import { decideRouting, type RoutingDecision } from "./routing";
import {
  TelegramApiError,
  TelegramClient,
  getTelegramConfig,
  type InlineKeyboardButton,
  type InlineKeyboardMarkup,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramPhotoSize,
  type TelegramUpdate,
} from "./telegram";
import type {
  Extraction,
  ImagePayload,
  InputKind,
  MonthlyIncomeStats,
  MonthlyStats,
  ParsedTransaction,
  TransactionDraft,
  ValidationResult,
} from "./types";
import {
  bytesToBase64,
  escapeHtml,
  formatMonthLabel,
  formatPercent,
  formatRub,
  getDateInTimeZone,
  isPlainObject,
  operationsLabel,
  pluralRu,
  sanitizeSingleLine,
  timingSafeEqualString,
  truncate,
} from "./utils";

const EMPTY_KEYBOARD: InlineKeyboardMarkup = { inline_keyboard: [] };
const GENERIC_ERROR =
  "⚠️ Внутренняя ошибка при обработке сообщения. Попробуйте ещё раз позже; подробности — в логах Worker.";

// ---------------------------------------------------------------------------
// HTTP-роутинг Worker
// ---------------------------------------------------------------------------

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ status: "ok", service: "beancount-ai-assistant", time: new Date().toISOString() });
    }
    const adminAction = /^\/admin\/webhook\/(set|info|delete)$/.exec(url.pathname)?.[1];
    if (adminAction) {
      if (request.method !== "POST") return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
      return handleAdminWebhook(adminAction as AdminWebhookAction, request, env, url.origin);
    }
    if (url.pathname === "/webhook") {
      if (request.method !== "POST") return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
      return handleWebhook(request, env);
    }
    return jsonResponse({ ok: false, error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

type AdminWebhookAction = "set" | "info" | "delete";

/**
 * Управление Telegram webhook через Worker: POST /admin/webhook/{set|info|delete}.
 * Нужен, когда с машины студента недоступен api.telegram.org, но Worker доступен.
 * Защита — заголовок X-Admin-Secret, равный TELEGRAM_WEBHOOK_SECRET (сравнение
 * за постоянное время). URL webhook всегда строится из origin этого Worker'а.
 */
async function handleAdminWebhook(
  action: AdminWebhookAction,
  request: Request,
  env: Env,
  origin: string,
): Promise<Response> {
  let expectedSecret: string;
  try {
    expectedSecret = requireEnv(env, "TELEGRAM_WEBHOOK_SECRET");
  } catch (error) {
    logEvent("admin.webhook", "misconfigured", { action, error: errorSummary(error) }, "error");
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }
  const providedSecret = request.headers.get("X-Admin-Secret") ?? "";
  if (!timingSafeEqualString(providedSecret, expectedSecret)) {
    logEvent("admin.webhook", "rejected_secret", { action }, "warn");
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
  }

  const webhookUrl = `${origin.replace(/\/+$/, "")}/webhook`;
  if (action === "set" && !/^https:\/\//i.test(webhookUrl)) {
    logEvent("admin.webhook", "invalid_origin", { action }, "warn");
    return jsonResponse({ ok: false, error: "Webhook URL must use https" }, 400);
  }

  try {
    const telegram = new TelegramClient(getTelegramConfig(env));
    logEvent("admin.webhook", "requested", { action, ...(action === "set" ? { webhookUrl } : {}) });
    if (action === "set") {
      const result = await telegram.setWebhook(webhookUrl, expectedSecret);
      return jsonResponse({ ok: true, action, result, url: webhookUrl });
    }
    if (action === "delete") {
      const result = await telegram.deleteWebhook(false);
      return jsonResponse({ ok: true, action, result });
    }
    const result = await telegram.getWebhookInfo();
    return jsonResponse({ ok: true, action, result });
  } catch (error) {
    logEvent("admin.webhook", "failed", { action, error: errorSummary(error) }, "error");
    if (error instanceof TelegramApiError) {
      return jsonResponse({ ok: false, error: "Telegram API error", description: error.description }, 502);
    }
    if (error instanceof ConfigError) {
      return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
    }
    return jsonResponse({ ok: false, error: "Internal error" }, 500);
  }
}

async function handleWebhook(request: Request, env: Env): Promise<Response> {
  let expectedSecret: string;
  try {
    expectedSecret = requireEnv(env, "TELEGRAM_WEBHOOK_SECRET");
  } catch (error) {
    logEvent("stage0.webhook", "misconfigured", { error: errorSummary(error) }, "error");
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }
  const providedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!timingSafeEqualString(providedSecret, expectedSecret)) {
    logEvent("stage0.webhook", "rejected_secret", {}, "warn");
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    logEvent("stage0.webhook", "invalid_json", {}, "warn");
    return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
  }
  if (!isPlainObject(payload) || typeof payload.update_id !== "number") {
    logEvent("stage0.webhook", "invalid_update", {}, "warn");
    return jsonResponse({ ok: false, error: "Invalid update" }, 400);
  }

  const update = payload as unknown as TelegramUpdate;
  logEvent("stage0.webhook", "update_received", {
    updateId: update.update_id,
    kind: update.callback_query ? "callback_query" : update.message ? "message" : "other",
  });

  try {
    await routeUpdate(update, env);
  } catch (error) {
    // Ошибку не пробрасываем: иначе Telegram будет бесконечно повторять update.
    logEvent("worker", "unhandled_update_error", { updateId: update.update_id, error: errorSummary(error) }, "error");
  }
  return jsonResponse({ ok: true });
}

async function routeUpdate(update: TelegramUpdate, env: Env): Promise<void> {
  const errorChatId = update.message?.chat.id ?? update.callback_query?.from.id ?? null;
  let telegram: TelegramClient | null = null;
  try {
    telegram = new TelegramClient(getTelegramConfig(env));
    const core = getCoreConfig(env);

    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, env, telegram, core);
      return;
    }
    const message = update.message;
    if (!message) {
      logEvent("stage1.input", "update_ignored", { reason: "unsupported_update_type" });
      return;
    }
    if (!message.from || message.from.is_bot || message.from.id !== core.allowedUserId) {
      logEvent("stage1.auth", "access_denied", { kind: "message" }, "warn");
      return;
    }
    if (message.chat.type !== "private") {
      logEvent("stage1.auth", "non_private_chat_ignored", { chatType: message.chat.type }, "warn");
      return;
    }
    await handleMessage(message, env, telegram, core);
  } catch (error) {
    logEvent("worker", "unhandled_update_error", { updateId: update.update_id, error: errorSummary(error) }, "error");
    const allowed = env.ALLOWED_USER_ID?.trim();
    if (telegram && errorChatId !== null && allowed === String(errorChatId)) {
      try {
        await telegram.sendMessage(errorChatId, GENERIC_ERROR);
      } catch (sendError) {
        logEvent("worker", "error_notification_failed", { error: errorSummary(sendError) }, "error");
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Этап 1: команды, валидация входа и подготовка медиа
// ---------------------------------------------------------------------------

function classifyMessage(message: TelegramMessage): string {
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    return message.caption?.trim() ? "photo_with_caption" : "photo_only";
  }
  if (typeof message.text === "string") {
    const text = message.text.trim();
    return text.startsWith("/") ? "command" : text ? "text" : "empty_text";
  }
  if (message.sticker) return "sticker";
  if (message.document) return "document";
  if (message.voice) return "voice";
  if (message.audio) return "audio";
  if (message.video) return "video";
  if (message.video_note) return "video_note";
  if (message.animation) return "animation";
  if (message.location) return "location";
  if (message.contact) return "contact";
  if (message.poll) return "poll";
  if (message.dice) return "dice";
  if (message.story) return "story";
  return "unsupported";
}

const START_TEXT = `👋 <b>AI-ассистент личного учёта Beancount</b>

Пришлите операцию текстом или фото чека / скриншота банка:
• «Кофе в ИТМО 220р»
• «Пришла стипендия 4500»
• фото чека с подписью или без неё

Я извлеку данные, проверю их и добавлю проводку в <code>ledger.beancount</code> в GitHub.

<b>Команды</b>
/stats — расходы за текущий месяц, диаграмма и совет
/income — доходы за текущий месяц, баланс и совет
/last — последние 5 записей из ledger; можно исправить или удалить
/help — правила и примеры`;

const HELP_TEXT = `ℹ️ <b>Как я работаю</b>

1. Текст или фото → мультимодальная LLM извлекает сумму, дату, категорию и счёт.
2. Код проверяет сумму, дату и счета по белому списку <code>open</code>-директив.
3. Если данных не хватает или уверенность ниже 0.75 — я задам уточняющий вопрос и <b>ничего не запишу</b>.
4. Расход от 5000 ₽ и любой доход требуют подтверждения кнопкой.
5. Остальные расходы до 5000 ₽ и переводы записываются сразу — новым коммитом в GitHub.
6. Если фото не про финансы (мем, кот, пейзаж) — я объясню отказ и не трону файл.

<b>Команды</b>
/stats — расходы за текущий месяц с диаграммой, доходы, баланс и совет
/income — доходы за текущий месяц по статьям, расходы, баланс и совет
/last [N] — последние N записей журнала (по умолчанию 5) с кнопками «✏️ Изменить» и «🗑 Удалить»
/help — эта справка

<b>Исправление операций</b>
Откройте /last и нажмите под нужной операцией:
• «✏️ Изменить» — сумма, категория, дата, получатель или описание;
• «🗑 Удалить» — удалить операцию с подтверждением.
Для ввода нового значения ответьте (Reply) на сообщение с подсказкой. Изменения сохраняются в <code>ledger.beancount</code> отдельным коммитом.

<b>Примеры сообщений</b>
• «Шаверма и чай у метро 340р»
• «Купил тетрадки» → попрошу уточнить сумму
• «Перевёл 3000 на накопительный счёт»
• фото чека без подписи`;

function parseCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match?.[1]) return null;
  return { name: match[1].toLowerCase(), args: match[2] ?? "" };
}

async function handleMessage(
  message: TelegramMessage,
  env: Env,
  telegram: TelegramClient,
  core: CoreConfig,
): Promise<void> {
  const chatId = message.chat.id;
  const kind = classifyMessage(message);
  logEvent("stage1.input", "message_received", {
    kind,
    messageId: message.message_id,
    textChars: typeof message.text === "string" ? message.text.length : 0,
    captionChars: typeof message.caption === "string" ? message.caption.length : 0,
    preview: truncate(sanitizeSingleLine(message.text ?? message.caption ?? "", 140), 140),
  });

  const editPrompt = parseEditPromptMarker(message.reply_to_message?.text);
  if (editPrompt) {
    const isPhoto = Array.isArray(message.photo) && message.photo.length > 0;
    if (isPhoto) {
      logEvent("stage6.edit", "photo_reply_rejected", {
        field: editPrompt.field,
        transactionId: editPrompt.id.slice(0, 8),
      });
      await telegram.sendMessage(
        chatId,
        `✏️ Для изменения поля «${EDIT_FIELD_INFO[editPrompt.field].title}» пришлите новое значение обычным текстом (без фото). Файл <code>ledger.beancount</code> не изменён.`,
        { parseMode: "HTML" },
      );
      return;
    }
    if (typeof message.text === "string" && !message.text.trim().startsWith("/")) {
      await handleEditValueReply(editPrompt, message, env, telegram, core);
      return;
    }
  }

  if (typeof message.text === "string") {
    const text = message.text.trim();
    if (text.startsWith("/")) {
      const command = parseCommand(text);
      if (!command) {
        await telegram.sendMessage(chatId, "Неизвестная команда. Доступны: /start, /help, /stats, /income, /last.", { parseMode: "HTML" });
        return;
      }
      await handleCommand(command.name, command.args, env, telegram, chatId, core);
      return;
    }
    if (!text) {
      await telegram.sendMessage(chatId, "Пустое сообщение. Пришлите текст операции или фото чека.");
      return;
    }
    await runTransactionPipeline({ chatId, inputKind: "text", text, imageDataUrl: null }, env, telegram, core);
    return;
  }

  if (Array.isArray(message.photo) && message.photo.length > 0) {
    await handlePhotoMessage(message, env, telegram, core);
    return;
  }

  await sendUnsupportedMessage(message, telegram, chatId, kind);
}

async function handleCommand(
  name: string,
  args: string,
  env: Env,
  telegram: TelegramClient,
  chatId: number,
  core: CoreConfig,
): Promise<void> {
  switch (name) {
    case "start":
      await telegram.sendMessage(chatId, START_TEXT, { parseMode: "HTML" });
      return;
    case "help":
      await telegram.sendMessage(chatId, HELP_TEXT, { parseMode: "HTML" });
      return;
    case "stats":
      await handleStats(env, telegram, chatId, core);
      return;
    case "income":
      await handleIncome(env, telegram, chatId, core);
      return;
    case "last":
      await handleLast(env, telegram, chatId, parseLastLimit(args));
      return;
    default:
      await telegram.sendMessage(chatId, "Неизвестная команда. Доступны: /start, /help, /stats, /income, /last.");
  }
}

async function sendUnsupportedMessage(
  message: TelegramMessage,
  telegram: TelegramClient,
  chatId: number,
  kind: string,
): Promise<void> {
  let text: string;
  if (kind === "sticker") {
    text = "Стикеры не поддерживаются. Я работаю только с текстом и фотографиями чеков или банковских операций. Файл ledger.beancount не изменён.";
  } else if (kind === "document") {
    const isImage = Boolean(message.document?.mime_type?.startsWith("image/"));
    text = isImage
      ? "Изображение пришло файлом. Пришлите его как обычное фото (сжатое Telegram), чтобы я мог проанализировать чек. Файл ledger.beancount не изменён."
      : "Документы и файлы не поддерживаются. Пришлите текст операции или фото чека как изображение. Файл ledger.beancount не изменён.";
  } else if (kind === "voice" || kind === "audio" || kind === "video" || kind === "video_note" || kind === "animation") {
    text = "Аудио, видео и анимации не поддерживаются. Пришлите текст или фото чека / скриншот операции. Файл ledger.beancount не изменён.";
  } else if (kind === "location" || kind === "contact" || kind === "poll" || kind === "dice" || kind === "story") {
    text = "Геолокации, контакты, опросы и истории не поддерживаются. Пришлите текст операции или фото чека. Файл ledger.beancount не изменён.";
  } else {
    text = "Этот тип сообщения не поддерживается. Пришлите текст операции или фото чека / скриншот банка. Файл ledger.beancount не изменён.";
  }
  logEvent("stage1.validation", "unsupported_input_rejected", { kind, llmCalled: false });
  await telegram.sendMessage(chatId, text);
}

function pickLargestPhoto(photos: readonly TelegramPhotoSize[]): TelegramPhotoSize {
  return photos.reduce((best, current) => {
    const bestArea = (best.width ?? 0) * (best.height ?? 0);
    const currentArea = (current.width ?? 0) * (current.height ?? 0);
    if (currentArea !== bestArea) return currentArea > bestArea ? current : best;
    return (current.file_size ?? 0) > (best.file_size ?? 0) ? current : best;
  });
}

const PHOTO_TOO_LARGE =
  "Фото слишком большое для анализа. Пришлите скриншот или фото меньшего размера (до 8 МБ). Файл ledger.beancount не изменён.";
const PHOTO_DOWNLOAD_FAILED =
  "Не удалось скачать фото из Telegram. Попробуйте отправить его ещё раз. Файл ledger.beancount не изменён.";

async function handlePhotoMessage(
  message: TelegramMessage,
  env: Env,
  telegram: TelegramClient,
  core: CoreConfig,
): Promise<void> {
  const chatId = message.chat.id;
  const photo = pickLargestPhoto(message.photo ?? []);
  logEvent("stage1.media", "photo_prepare_started", { fileIdPresent: Boolean(photo.file_id) });
  let image: ImagePayload;
  try {
    const file = await telegram.getFile(photo.file_id);
    if (typeof file.file_size === "number" && file.file_size > core.maxImageBytes) {
      logEvent("stage1.media", "photo_rejected_too_large", { fileSize: file.file_size, maxBytes: core.maxImageBytes }, "warn");
      await telegram.sendMessage(chatId, PHOTO_TOO_LARGE);
      return;
    }
    if (!file.file_path) throw new TelegramApiError("getFile", "Telegram не вернул file_path");
    const downloaded = await telegram.downloadFile(file.file_path, core.maxImageBytes);
    const dataUrl = `data:${downloaded.mimeType};base64,${bytesToBase64(downloaded.bytes)}`;
    image = { dataUrl, mimeType: downloaded.mimeType, bytes: downloaded.bytes.byteLength };
    logEvent("stage1.media", "photo_prepared", {
      bytes: image.bytes,
      mimeType: image.mimeType,
      dataUrlChars: dataUrl.length,
    });
  } catch (error) {
    const tooLarge = error instanceof TelegramApiError && /превышает/.test(error.description);
    logEvent("stage1.media", "photo_download_failed", { error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, tooLarge ? PHOTO_TOO_LARGE : PHOTO_DOWNLOAD_FAILED);
    return;
  }

  const caption = (message.caption ?? "").trim();
  const inputKind: InputKind = caption ? "photo_with_caption" : "photo_only";
  await runTransactionPipeline({ chatId, inputKind, text: caption, imageDataUrl: image.dataUrl }, env, telegram, core);
}

// ---------------------------------------------------------------------------
// Этапы 2–4: LLM → валидация → ветвление → действие
// ---------------------------------------------------------------------------

interface PipelineInput {
  chatId: number;
  inputKind: InputKind;
  text: string;
  imageDataUrl: string | null;
}

function getGitHubClient(env: Env): GitHubClient {
  return new GitHubClient(getGitHubConfig(env));
}

function githubErrorMessage(error: unknown, action: string): string {
  if (error instanceof GitHubConflictError) {
    return "⚠️ <code>ledger.beancount</code> изменился во время обработки (конфликт версий GitHub). Повторите операцию ещё раз — данные не потеряны.";
  }
  if (error instanceof GitHubAuthError) {
    return "⚠️ GitHub отклонил доступ. Проверьте <code>GITHUB_TOKEN</code> и права <i>Contents: Read and write</i> у репозитория. Запись не выполнена.";
  }
  if (error instanceof GitHubError && error.kind === "validation") {
    return "⚠️ Счёт операции больше не доступен в актуальном <code>ledger.beancount</code>. Проверьте счета и отправьте операцию заново. Запись не выполнена.";
  }
  if (error instanceof GitHubError && error.status === 404) {
    return "⚠️ Репозиторий, ветка или файл не найдены в GitHub. Проверьте <code>GITHUB_OWNER</code>, <code>GITHUB_REPO</code>, <code>GITHUB_BRANCH</code> и что в репозитории есть хотя бы один коммит. Запись не выполнена.";
  }
  const code = error instanceof GitHubError && error.status ? ` (HTTP ${error.status})` : "";
  return `⚠️ Не удалось ${escapeHtml(action)}: GitHub API вернул ошибку${code}. Подробности — в логах Worker. Запись не выполнена.`;
}

function llmErrorMessage(error: unknown): string {
  const suffix = "\n\nФайл <code>ledger.beancount</code> не изменён. Попробуйте отправить сообщение ещё раз.";
  if (error instanceof LlmError) {
    if (error.code === "timeout") return `⏳ ИИ не ответил вовремя.${suffix}`;
    if (error.code === "http" && error.status === 429) {
      return `⏳ Бесплатная модель сейчас перегружена (HTTP 429). Подождите минуту и повторите.${suffix}`;
    }
    if (error.code === "http" || error.code === "network") {
      return `⚠️ LLM API временно недоступен${error.status ? ` (HTTP ${error.status})` : ""}.${suffix}`;
    }
    return `⚠️ ИИ вернул ответ не по схеме и не смог его исправить.${suffix}`;
  }
  return `⚠️ Не удалось получить ответ от ИИ.${suffix}`;
}

function buildRejectionMessage(extraction: Extraction): string {
  const reason = sanitizeSingleLine(
    extraction.rejection_reason ?? "Сообщение не похоже на финансовую операцию.",
    300,
  );
  return [
    "🚫 <b>Не могу записать это как финансовую операцию</b>",
    "",
    `Причина: ${escapeHtml(reason)}`,
    "",
    "Файл <code>ledger.beancount</code> не изменён. Пришлите текст операции или фото чека / банковского документа.",
  ].join("\n");
}

function buildClarificationMessage(extraction: Extraction, decision: RoutingDecision): string {
  const reasons = decision.reasons.length > 0 ? decision.reasons : ["Уточните параметры операции."];
  const bullets = reasons
    .slice(0, 8)
    .map((reason) => `• ${escapeHtml(reason)}`)
    .join("\n");
  const confidencePercent = Math.round(Math.max(0, Math.min(1, extraction.confidence)) * 100);
  return [
    "🤔 <b>Нужно уточнить данные — файл не изменён</b>",
    "",
    bullets,
    "",
    `Уверенность распознавания: ${confidencePercent}%.`,
    "Файл <code>ledger.beancount</code> не изменён.",
    "",
    "Пришлите операцию заново одним сообщением, например:",
    "«Кофе в ИТМО 220 ₽, наличные» или «Стипендия 4500 ₽ на карту».",
  ].join("\n");
}

function buildPendingPreview(draft: TransactionDraft, reasons: string[], confidence: number): string {
  const transaction = formatBeancountTransaction(draft);
  const confidencePercent = Math.round(Math.max(0, Math.min(1, confidence)) * 100);
  const reasonLine = reasons.map((reason) => `• ${escapeHtml(reason)}`).join("\n");
  return [
    "⚠️ <b>Нужно подтверждение перед записью</b>",
    "",
    reasonLine,
    "",
    `<pre>${escapeHtml(transaction)}</pre>`,
    "",
    `<b>Тип:</b> ${typeLabel(draft.type)} · <b>Сумма:</b> ${formatRub(draft.amount)}`,
    `<b>Уверенность ИИ:</b> ${confidencePercent}%`,
    "",
    "Записать операцию в GitHub новым коммитом?",
  ].join("\n");
}

function pendingKeyboard(id: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "✅ Записать в GitHub", callback_data: `confirm:${id}` },
        { text: "❌ Отмена", callback_data: `cancel:${id}` },
      ],
    ],
  };
}

interface WrittenMessageInput {
  draft: TransactionDraft;
  transaction: string;
  commitSha: string;
  commitUrl: string;
  statsLine: string;
  confirmed: boolean;
}

function buildWrittenMessage(input: WrittenMessageInput): string {
  const title = input.confirmed
    ? "✅ <b>Подтверждено и записано в GitHub</b>"
    : "✅ <b>Запись добавлена в ledger.beancount</b>";
  const parts = [title, "", `<pre>${escapeHtml(input.transaction)}</pre>`, ""];
  if (input.statsLine) parts.push(input.statsLine, "");
  parts.push(
    `Коммит: <a href="${escapeHtml(input.commitUrl)}">${escapeHtml(input.commitSha.slice(0, 7))}</a>`,
  );
  return parts.join("\n");
}

function buildMiniStatsLine(stats: ReturnType<typeof parseMonthlyStats>, draft: TransactionDraft, currentMonth: string): string {
  const monthLabel = formatMonthLabel(currentMonth);
  let line: string;
  if (draft.type === "expense") {
    const category = stats.categories.find((item) => item.account === draft.target_account);
    const name = escapeHtml(categoryLabel(draft.target_account));
    if (category) {
      line = `📈 <b>${name}</b> за ${monthLabel}: <b>${formatRub(category.total)}</b> (${operationsLabel(category.count)}).`;
    } else {
      line = `📈 Расходов по категории «${name}» за ${monthLabel} пока нет.`;
    }
  } else {
    line = `📈 Всего расходов за ${monthLabel}: <b>${formatRub(stats.totalExpenses)}</b>.`;
  }
  if (!draft.date.startsWith(`${currentMonth}-`)) {
    line += `\nℹ️ Операция датирована ${draft.date}; статистика показана за текущий месяц.`;
  }
  return line;
}

function buildMiniStatsForLedger(
  ledgerContent: string,
  draft: TransactionDraft,
  currentMonth: string,
  core: CoreConfig,
): string {
  const currency = core.allowedCurrencies[0] ?? "RUB";
  const stats = parseMonthlyStats(ledgerContent, currentMonth, currency);
  return buildMiniStatsLine(stats, draft, currentMonth);
}

async function runTransactionPipeline(
  input: PipelineInput,
  env: Env,
  telegram: TelegramClient,
  core: CoreConfig,
): Promise<void> {
  const { chatId } = input;

  let gh: GitHubClient;
  try {
    gh = getGitHubClient(env);
  } catch (error) {
    logEvent("stage2.ledger", "github_config_error", { error: errorSummary(error) }, "error");
    await telegram.sendMessage(
      chatId,
      "⚙️ GitHub не настроен: проверьте переменные окружения Worker (<code>GITHUB_OWNER</code>, <code>GITHUB_REPO</code>, <code>GITHUB_TOKEN</code>). Запись не выполнена.",
      { parseMode: "HTML" },
    );
    return;
  }

  await telegram.sendChatAction(chatId, "typing").catch((error: unknown) => {
    logEvent("stage2.llm", "chat_action_failed", { error: errorSummary(error) }, "warn");
  });

  // --- Этап 2a: актуальные счета из ledger.beancount ---
  let ledger: GitHubFile;
  try {
    ledger = await readLedgerOrInitialize(gh);
  } catch (error) {
    logEvent("stage2.ledger", "ledger_load_failed", { error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, githubErrorMessage(error, "прочитать ledger.beancount из GitHub"), {
      parseMode: "HTML",
    });
    return;
  }

  const { accounts, source: accountsSource } = resolveAccounts(ledger.content);
  const today = getDateInTimeZone(new Date(), core.timezone);
  logEvent("stage2.ledger", "accounts_resolved", {
    source: accountsSource,
    count: accounts.length,
    accounts,
    ledgerSha: ledger.sha.slice(0, 7),
    today,
  });

  // --- Этап 2b: мультимодальная LLM ---
  let llmResult: ExtractionResult;
  try {
    llmResult = await extractTransaction(env, {
      accounts,
      today,
      timezone: core.timezone,
      inputKind: input.inputKind,
      text: input.text,
      imageDataUrl: input.imageDataUrl,
      allowedCurrencies: core.allowedCurrencies,
    });
  } catch (error) {
    logEvent("stage2.llm", "extraction_failed", { error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, llmErrorMessage(error), { parseMode: "HTML" });
    return;
  }

  const extraction = llmResult.extraction;
  logEvent("stage2.llm", "extraction_ready", {
    provider: llmResult.meta.provider,
    model: llmResult.meta.model,
    attempts: llmResult.meta.attempts,
    latencyMs: llmResult.meta.latencyMs,
    extraction,
  });

  // --- Этап 3: валидация и маршрутизация ---
  const validation: ValidationResult = validateExtraction(extraction, {
    accounts,
    allowedCurrencies: core.allowedCurrencies,
    today,
  });
  const decision = decideRouting(extraction, validation, {
    confidenceThreshold: core.confidenceThreshold,
    confirmationThreshold: core.confirmationThreshold,
  });
  logEvent("stage3.validation", "validation_finished", {
    ok: validation.ok,
    issues: validation.issues,
    branch: decision.branch,
    reasons: decision.reasons,
    confidence: extraction.confidence,
    type: extraction.type,
    amount: extraction.amount,
    currency: extraction.currency,
  });

  // --- Этап 4: ветвление ---
  if (decision.branch === "reject") {
    logEvent("stage4.branch", "decision", { branch: "reject", written: false, pendingCreated: false });
    await telegram.sendMessage(chatId, buildRejectionMessage(extraction), { parseMode: "HTML" });
    return;
  }

  if (decision.branch === "clarify" || !validation.draft) {
    logEvent("stage4.branch", "decision", { branch: "clarify", written: false, pendingCreated: false });
    await telegram.sendMessage(chatId, buildClarificationMessage(extraction, decision), { parseMode: "HTML" });
    return;
  }

  const draft = validation.draft;

  if (decision.branch === "confirm") {
    await startConfirmationBranch(gh, telegram, core, chatId, draft, extraction.confidence, decision);
    return;
  }

  await writeImmediately(gh, telegram, core, chatId, draft, today);
}

async function writeImmediately(
  gh: GitHubClient,
  telegram: TelegramClient,
  core: CoreConfig,
  chatId: number,
  draft: TransactionDraft,
  today: string,
): Promise<void> {
  let appended;
  try {
    appended = await appendLedgerTransaction(gh, draft);
  } catch (error) {
    logEvent("stage4.write", "write_failed", { branch: "write", error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, githubErrorMessage(error, "записать операцию в ledger.beancount"), {
      parseMode: "HTML",
    });
    return;
  }

  logEvent("stage4.write", "ledger_committed", {
    branch: "write",
    written: true,
    pendingId: null,
    commitSha: appended.commitSha,
    attempts: appended.attempts,
    type: draft.type,
    amount: draft.amount,
    currency: draft.currency,
    targetAccount: draft.target_account,
  });

  let statsLine = "";
  try {
    statsLine = buildMiniStatsForLedger(appended.content, draft, today.slice(0, 7), core);
  } catch (error) {
    logEvent("stage4.write", "mini_stats_failed", { error: errorSummary(error) }, "warn");
  }

  const message = buildWrittenMessage({
    draft,
    transaction: appended.transaction,
    commitSha: appended.commitSha,
    commitUrl: gh.commitUrl(appended.commitSha),
    statsLine,
    confirmed: false,
  });
  try {
    await telegram.sendMessage(chatId, message, { parseMode: "HTML" });
    logEvent("stage4.write", "success_notified", { branch: "write", commitSha: appended.commitSha });
  } catch (error) {
    logEvent("stage4.write", "notification_failed", { commitSha: appended.commitSha, error: errorSummary(error) }, "error");
    throw error;
  }
}

async function startConfirmationBranch(
  gh: GitHubClient,
  telegram: TelegramClient,
  core: CoreConfig,
  chatId: number,
  draft: TransactionDraft,
  confidence: number,
  decision: RoutingDecision,
): Promise<void> {
  const pendingId = createPendingId();
  const record = createPendingRecord({
    id: pendingId,
    transaction: draft,
    telegramChatId: chatId,
    ttlMinutes: core.pendingTtlMinutes,
  });

  try {
    await createPendingRecordFile(gh, record);
  } catch (error) {
    logEvent("stage4.confirm", "pending_create_failed", { pendingId, error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, githubErrorMessage(error, "сохранить заявку на подтверждение"), {
      parseMode: "HTML",
    });
    return;
  }

  try {
    const sent = await telegram.sendMessage(
      chatId,
      buildPendingPreview(draft, decision.reasons, confidence),
      { parseMode: "HTML", replyMarkup: pendingKeyboard(pendingId) },
    );
    logEvent("stage4.branch", "decision", {
      branch: "confirm",
      written: false,
      pendingCreated: true,
      pendingId,
      messageId: sent.message_id,
      reasons: decision.reasons,
      type: draft.type,
      amount: draft.amount,
    });
  } catch (error) {
    // Заявка останется в GitHub и истечёт по TTL; ledger не изменён.
    logEvent("stage4.confirm", "preview_send_failed", { pendingId, error: errorSummary(error) }, "error");
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Этап 5: аналитика (/stats, /income) и /last
// ---------------------------------------------------------------------------

/** Блок «доходы/расходы/баланс + совет» в конце отчётов /stats и /income. */
function buildFinanceFooter(
  stats: MonthlyStats,
  income: MonthlyIncomeStats,
  mode: "stats" | "income",
): string {
  const advice = buildMonthlyAdvice(stats, income);
  const comparison =
    mode === "stats"
      ? `Доходы за месяц: <b>${formatRub(income.totalIncome)}</b>`
      : `Расходы за месяц: <b>${formatRub(stats.totalExpenses)}</b>`;
  const balance = formatSignedRub(income.totalIncome - stats.totalExpenses);
  return [
    comparison,
    `Баланс (доходы − расходы): <b>${balance}</b>`,
    "",
    "💡 <b>Совет</b>",
    `${advice.emoji} ${escapeHtml(advice.text)}`,
  ].join("\n");
}

function buildStatsSummary(stats: MonthlyStats, income: MonthlyIncomeStats): string {
  const lines = [
    `📊 <b>${escapeHtml(formatStatsHeader(stats))}</b>`,
    `Всего: <b>${formatRub(stats.totalExpenses)}</b> · ${operationsLabel(stats.transactionCount)}`,
    "",
  ];
  for (const category of stats.categories) {
    lines.push(
      `• ${escapeHtml(category.label)} — <b>${formatRub(category.total)}</b> (${formatPercent(category.total, stats.totalExpenses)})`,
    );
  }
  lines.push("", buildFinanceFooter(stats, income, "stats"));
  return lines.join("\n");
}

function buildIncomeSummary(income: MonthlyIncomeStats, stats: MonthlyStats): string {
  const lines = [
    `💰 <b>${escapeHtml(formatIncomeHeader(income))}</b>`,
    `Всего: <b>${formatRub(income.totalIncome)}</b> · ${operationsLabel(income.transactionCount)}`,
    "",
  ];
  for (const category of income.categories) {
    lines.push(
      `• ${escapeHtml(category.label)} — <b>${formatRub(category.total)}</b> (${formatPercent(category.total, income.totalIncome)})`,
    );
  }
  lines.push("", buildFinanceFooter(stats, income, "income"));
  return lines.join("\n");
}

async function handleStats(
  env: Env,
  telegram: TelegramClient,
  chatId: number,
  core: CoreConfig,
): Promise<void> {
  let gh: GitHubClient;
  let ledger: GitHubFile;
  try {
    gh = getGitHubClient(env);
    ledger = await readLedgerOrInitialize(gh);
  } catch (error) {
    logEvent("stage5.stats", "stats_failed", { error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, githubErrorMessage(error, "прочитать ledger.beancount для статистики"), {
      parseMode: "HTML",
    });
    return;
  }

  const month = getDateInTimeZone(new Date(), core.timezone).slice(0, 7);
  const currency = core.allowedCurrencies[0] ?? "RUB";
  const stats = parseMonthlyStats(ledger.content, month, currency);
  const income = parseMonthlyIncomeStats(ledger.content, month, currency);
  logEvent("stage5.stats", "stats_computed", {
    month,
    currency: stats.currency,
    totalExpenses: stats.totalExpenses,
    transactionCount: stats.transactionCount,
    totalIncome: income.totalIncome,
    incomeTransactionCount: income.transactionCount,
    categories: stats.categories.map((category) => ({
      account: category.account,
      total: category.total,
      count: category.count,
    })),
  });

  if (stats.categories.length === 0) {
    const noExpenses = `📊 За ${formatMonthLabel(month)} расходов в <code>ledger.beancount</code> пока нет.`;
    const text =
      income.categories.length > 0
        ? `${noExpenses}\n\n${buildFinanceFooter(stats, income, "stats")}`
        : noExpenses;
    await telegram.sendMessage(chatId, text, { parseMode: "HTML" });
    return;
  }

  const chartUrl = buildExpenseChartUrl(stats);
  if (chartUrl) {
    logEvent("stage5.stats", "chart_url_built", { month, urlChars: chartUrl.length });
    try {
      await telegram.sendPhoto(chatId, chartUrl, {
        caption: `📊 Расходы за ${formatMonthLabel(month)}`,
        parseMode: "HTML",
      });
      logEvent("stage5.stats", "chart_sent", { month });
    } catch (error) {
      logEvent("stage5.stats", "chart_send_failed", { month, error: errorSummary(error) }, "warn");
    }
  }

  await telegram.sendMessage(chatId, buildStatsSummary(stats, income), { parseMode: "HTML" });
}

async function handleIncome(
  env: Env,
  telegram: TelegramClient,
  chatId: number,
  core: CoreConfig,
): Promise<void> {
  let gh: GitHubClient;
  let ledger: GitHubFile;
  try {
    gh = getGitHubClient(env);
    ledger = await readLedgerOrInitialize(gh);
  } catch (error) {
    logEvent("stage5.income", "income_failed", { error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, githubErrorMessage(error, "прочитать ledger.beancount для отчёта о доходах"), {
      parseMode: "HTML",
    });
    return;
  }

  const month = getDateInTimeZone(new Date(), core.timezone).slice(0, 7);
  const currency = core.allowedCurrencies[0] ?? "RUB";
  const income = parseMonthlyIncomeStats(ledger.content, month, currency);
  const stats = parseMonthlyStats(ledger.content, month, currency);
  logEvent("stage5.income", "income_computed", {
    month,
    currency: income.currency,
    totalIncome: income.totalIncome,
    transactionCount: income.transactionCount,
    totalExpenses: stats.totalExpenses,
    categories: income.categories.map((category) => ({
      account: category.account,
      total: category.total,
      count: category.count,
    })),
  });

  if (income.categories.length === 0) {
    const noIncome = `💰 За ${formatMonthLabel(month)} доходов в <code>ledger.beancount</code> пока нет.`;
    const text =
      stats.categories.length > 0
        ? `${noIncome}\n\n${buildFinanceFooter(stats, income, "income")}`
        : noIncome;
    await telegram.sendMessage(chatId, text, { parseMode: "HTML" });
    return;
  }

  await telegram.sendMessage(chatId, buildIncomeSummary(income, stats), { parseMode: "HTML" });
}

const LAST_DEFAULT_LIMIT = 5;
const LAST_MAX_LIMIT = 20;

/**
 * Разбирает аргумент `/last N`: по умолчанию 5, допустимый диапазон 1…20.
 * Некорректный аргумент не ломает команду — используется значение по умолчанию.
 */
function parseLastLimit(args: string): number {
  const token = args.trim().split(/\s+/)[0] ?? "";
  if (!token || !/^\d+$/.test(token)) return LAST_DEFAULT_LIMIT;
  const parsed = Number.parseInt(token, 10);
  if (!Number.isFinite(parsed)) return LAST_MAX_LIMIT;
  return Math.min(LAST_MAX_LIMIT, Math.max(1, parsed));
}

function buildLastTitle(shown: number, limit: number): string {
  if (shown !== limit) return "📒 <b>Последние записи в ledger.beancount</b>";
  if (limit === 1) return "📒 <b>Последняя запись в ledger.beancount</b>";
  const word = pluralRu(limit, ["запись", "записи", "записей"]);
  return `📒 <b>Последние ${limit} ${word} в ledger.beancount</b>`;
}

function buildLastMessage(
  blocks: TransactionBlock[],
  limit: number,
): { text: string; replyMarkup: InlineKeyboardMarkup } {
  if (blocks.length === 0) {
    return {
      text: "📒 В <code>ledger.beancount</code> пока нет транзакций.",
      replyMarkup: EMPTY_KEYBOARD,
    };
  }
  const recent = blocks.slice(-limit).reverse();
  const parts = [buildLastTitle(recent.length, limit)];
  for (const [index, block] of recent.entries()) {
    parts.push(`<b>${index + 1}.</b>\n<pre>${escapeHtml(block.transaction.raw)}</pre>`);
  }
  const rows: InlineKeyboardButton[][] = recent.map((block, index) => [
    { text: `✏️ Изменить №${index + 1}`, callback_data: `edit:${block.id}` },
    { text: `🗑 Удалить №${index + 1}`, callback_data: `del:${block.id}` },
  ]);
  rows.push([{ text: "🔄 Обновить", callback_data: "last" }]);
  return { text: parts.join("\n\n"), replyMarkup: { inline_keyboard: rows } };
}

async function handleLast(
  env: Env,
  telegram: TelegramClient,
  chatId: number,
  limit = LAST_DEFAULT_LIMIT,
): Promise<void> {
  try {
    const gh = getGitHubClient(env);
    const ledger = await readLedgerOrInitialize(gh);
    const blocks = parseTransactionBlocks(ledger.content);
    const { text, replyMarkup } = buildLastMessage(blocks, limit);
    logEvent("stage5.last", "last_requested", {
      totalTransactions: blocks.length,
      limit,
      shown: Math.min(limit, blocks.length),
    });
    await telegram.sendMessage(chatId, text, { parseMode: "HTML", replyMarkup });
  } catch (error) {
    logEvent("stage5.last", "last_failed", { error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, githubErrorMessage(error, "прочитать ledger.beancount"), {
      parseMode: "HTML",
    });
  }
}

// ---------------------------------------------------------------------------
// Этап 6: исправление и удаление записанных операций (кнопки под /last)
// ---------------------------------------------------------------------------

type TxEditField = "amount" | "date" | "payee" | "narration";
type EditKind = TxEditField | "category";

interface EditPromptMarker {
  id: string;
  field: TxEditField;
}

const EDIT_MARKER_RE = /#edit-([a-f0-9]{16})-(amount|date|payee|narration)(?![a-z])/;

/**
 * Маркер `#edit-<id>-<field>` хранится в тексте сообщения-подсказки.
 * Когда пользователь отвечает на него (Reply), Telegram присылает текст
 * подсказки в `reply_to_message.text` — отдельное хранилище состояния не нужно.
 */
function parseEditPromptMarker(text: string | undefined): EditPromptMarker | null {
  if (typeof text !== "string") return null;
  const match = EDIT_MARKER_RE.exec(text);
  if (!match?.[1] || !match[2]) return null;
  const field = match[2] as TxEditField;
  return { id: match[1], field };
}

const EDIT_FIELD_INFO: Record<TxEditField, { title: string; promptHint: string }> = {
  amount: {
    title: "Сумма",
    promptHint:
      "Ответьте (Reply) на это сообщение новой суммой, например: <b>350</b> или <b>1 250,50 ₽</b>.",
  },
  date: {
    title: "Дата",
    promptHint:
      "Ответьте (Reply) на это сообщение новой датой в формате <b>ГГГГ-ММ-ДД</b> или <b>ДД.ММ.ГГГГ</b>.",
  },
  payee: {
    title: "Получатель",
    promptHint:
      "Ответьте (Reply) на это сообщение новым получателем (местом или контрагентом), например: <b>ВкусВилл</b>.",
  },
  narration: {
    title: "Описание",
    promptHint:
      "Ответьте (Reply) на это сообщение новым описанием операции, например: <b>Продукты на неделю</b>.",
  },
};

function editPromptHint(field: TxEditField, today: string): string {
  const info = EDIT_FIELD_INFO[field];
  if (field === "date") {
    return `${info.promptHint} Не позже сегодняшней даты, например: <b>${today}</b>.`;
  }
  return info.promptHint;
}

const EDIT_INPUT_ERRORS: Record<TxEditField, string> = {
  amount:
    "⚠️ <b>Не понял сумму.</b>\n\nПришлите положительное число, например: <b>350</b> или <b>1 250,50 ₽</b>. Ответьте (Reply) на сообщение с подсказкой ещё раз. Файл <code>ledger.beancount</code> не изменён.",
  date:
    "⚠️ <b>Не понял дату.</b>\n\nПришлите дату в формате <b>ГГГГ-ММ-ДД</b> или <b>ДД.ММ.ГГГГ</b>, например: <b>2026-12-20</b>. Ответьте (Reply) на сообщение с подсказкой ещё раз. Файл <code>ledger.beancount</code> не изменён.",
  payee:
    "⚠️ <b>Получатель не может быть пустым.</b>\n\nОтветьте (Reply) на сообщение с подсказкой именем получателя, например: <b>ВкусВилл</b>. Файл <code>ledger.beancount</code> не изменён.",
  narration:
    "⚠️ <b>Описание не может быть пустым.</b>\n\nОтветьте (Reply) на сообщение с подсказкой описанием операции, например: <b>Продукты на неделю</b>. Файл <code>ledger.beancount</code> не изменён.",
};

const EDIT_CANCELLED_MESSAGE =
  "✖️ <b>Действие отменено.</b>\n\n<code>ledger.beancount</code> не изменён. Откройте /last, чтобы продолжить работу с операциями.";

function lastOnlyKeyboard(label = "📒 К списку"): InlineKeyboardMarkup {
  return { inline_keyboard: [[{ text: label, callback_data: "last" }]] };
}

function editMenuKeyboard(id: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "💵 Сумма", callback_data: `eda:${id}` },
        { text: "🗂 Категория", callback_data: `edc:${id}` },
      ],
      [
        { text: "📅 Дата", callback_data: `edd:${id}` },
        { text: "🏷 Получатель", callback_data: `edp:${id}` },
      ],
      [
        { text: "📝 Описание", callback_data: `edn:${id}` },
        { text: "🗑 Удалить", callback_data: `del:${id}` },
      ],
      [
        { text: "📒 К списку", callback_data: "last" },
        { text: "✖️ Закрыть", callback_data: `edx:${id}` },
      ],
    ],
  };
}

function promptKeyboard(id: string): InlineKeyboardMarkup {
  return { inline_keyboard: [[{ text: "❌ Отмена", callback_data: `edx:${id}` }]] };
}

function categoryPickerAccounts(candidates: CategoryCandidates): string[] {
  return candidates.accounts.filter((account) => account !== candidates.current);
}

function categoryPickerKeyboard(id: string, accounts: string[]): InlineKeyboardMarkup {
  const rows: InlineKeyboardButton[][] = [];
  for (let index = 0; index < accounts.length; index += 2) {
    const row: InlineKeyboardButton[] = accounts.slice(index, index + 2).map((account) => ({
      text: categoryLabel(account),
      callback_data: `edcs:${id}:${account}`,
    }));
    rows.push(row);
  }
  rows.push([{ text: "⬅️ Назад к операции", callback_data: `edit:${id}` }]);
  rows.push([{ text: "📒 К списку", callback_data: "last" }]);
  return { inline_keyboard: rows };
}

function deleteConfirmKeyboard(id: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "🗑 Да, удалить", callback_data: `dely:${id}` },
        { text: "❌ Нет, оставить", callback_data: `edit:${id}` },
      ],
      [{ text: "📒 К списку", callback_data: "last" }],
    ],
  };
}

function afterEditKeyboard(id: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "✏️ Изменить ещё", callback_data: `edit:${id}` },
        { text: "📒 К списку", callback_data: "last" },
      ],
    ],
  };
}

function editCommitMessage(kind: EditKind, after: ParsedTransaction): string {
  const label = sanitizeSingleLine(after.payee || after.narration, 48);
  return `fix(ledger): edit ${kind} — ${after.date}${label ? ` ${label}` : ""}`;
}

function notFoundMessage(): string {
  return [
    "⚠️ <b>Операция не найдена</b>",
    "",
    "Возможно, её уже изменили или удалили. Откройте /last, чтобы увидеть актуальный список операций.",
  ].join("\n");
}

function buildEditMenuMessage(transaction: ParsedTransaction): string {
  return [
    "✏️ <b>Исправление операции</b>",
    "",
    `<pre>${escapeHtml(transaction.raw)}</pre>`,
    "",
    "Что изменить? Сумма, категория, дата, получатель или описание. Удаление — отдельной кнопкой.",
  ].join("\n");
}

function buildEditPromptMessage(
  transaction: ParsedTransaction,
  id: string,
  field: TxEditField,
  today: string,
): string {
  return [
    `✏️ <b>Изменение: ${escapeHtml(EDIT_FIELD_INFO[field].title)}</b>`,
    "",
    `<pre>${escapeHtml(transaction.raw)}</pre>`,
    "",
    editPromptHint(field, today),
    "",
    `#edit-${id}-${field}`,
  ].join("\n");
}

function buildEditSuccessMessage(
  changeLabel: string,
  after: ParsedTransaction,
  commitUrl: string,
  commitSha: string,
): string {
  return [
    "✅ <b>Операция исправлена</b>",
    "",
    `<pre>${escapeHtml(after.raw)}</pre>`,
    "",
    `<b>Изменено:</b> ${escapeHtml(changeLabel)}`,
    `Коммит: <a href="${escapeHtml(commitUrl)}">${escapeHtml(commitSha.slice(0, 7))}</a>`,
  ].join("\n");
}

function buildEditRejectedMessage(reason: string, hint: string): string {
  return [
    "⚠️ <b>Не удалось изменить операцию</b>",
    "",
    `Причина: ${escapeHtml(reason)}`,
    "",
    `${hint} Файл <code>ledger.beancount</code> не изменён.`,
  ].join("\n");
}

function buildCategoryPickerMessage(
  transaction: ParsedTransaction,
  candidates: CategoryCandidates,
  options: string[],
): string {
  const lines = [
    "🗂 <b>Выбор категории</b>",
    "",
    `<pre>${escapeHtml(transaction.raw)}</pre>`,
    "",
    `Сейчас: <b>${escapeHtml(categoryLabel(candidates.current))}</b> (<code>${escapeHtml(candidates.current)}</code>)`,
  ];
  if (options.length === 0) {
    lines.push(
      `Других открытых счетов в разделе <code>${escapeHtml(candidates.root)}</code> нет. Добавьте счёт директивой <code>open</code> в <code>ledger.beancount</code>.`,
    );
  } else {
    lines.push(
      `Доступные счета раздела <code>${escapeHtml(candidates.root)}</code> (из директив <code>open</code>):`,
    );
  }
  return lines.join("\n");
}

function buildDeleteConfirmMessage(transaction: ParsedTransaction): string {
  return [
    "🗑 <b>Удалить операцию?</b>",
    "",
    `<pre>${escapeHtml(transaction.raw)}</pre>`,
    "",
    "Операция будет удалена из <code>ledger.beancount</code> новым коммитом. История коммитов сохранится в GitHub.",
  ].join("\n");
}

function buildEditDeleteSuccessMessage(
  removed: ParsedTransaction,
  commitUrl: string,
  commitSha: string,
): string {
  return [
    "🗑 <b>Операция удалена из ledger.beancount</b>",
    "",
    `<pre>${escapeHtml(removed.raw)}</pre>`,
    "",
    `Коммит: <a href="${escapeHtml(commitUrl)}">${escapeHtml(commitSha.slice(0, 7))}</a>`,
  ].join("\n");
}

function buildDeleteRejectedMessage(reason: string): string {
  return [
    "⚠️ <b>Не удалось удалить операцию</b>",
    "",
    `Причина: ${escapeHtml(reason)}`,
    "",
    "Файл <code>ledger.beancount</code> не изменён. Откройте /last и попробуйте ещё раз.",
  ].join("\n");
}

/** Редактирует сообщение с кнопками, а при неудаче отправляет новое (с той же клавиатурой). */
async function editOrSend(
  telegram: TelegramClient,
  chatId: number,
  messageId: number | undefined,
  html: string,
  replyMarkup: InlineKeyboardMarkup = EMPTY_KEYBOARD,
): Promise<void> {
  if (messageId !== undefined) {
    try {
      await telegram.editMessageText(chatId, messageId, html, { parseMode: "HTML", replyMarkup });
      return;
    } catch (error) {
      logEvent("stage6.callback", "edit_message_failed", { error: errorSummary(error), fallback: "sendMessage" }, "warn");
    }
  }
  try {
    await telegram.sendMessage(chatId, html, { parseMode: "HTML", replyMarkup });
  } catch (error) {
    logEvent("stage6.callback", "final_message_failed", { error: errorSummary(error) }, "error");
  }
}

type TxCallbackAction =
  | { kind: "refreshList" }
  | { kind: "close"; id: string }
  | { kind: "openMenu"; id: string }
  | { kind: "pickCategory"; id: string }
  | { kind: "setCategory"; id: string; account: string }
  | { kind: "promptValue"; id: string; field: TxEditField }
  | { kind: "confirmDelete"; id: string }
  | { kind: "applyDelete"; id: string };

function parseTxCallback(data: string): TxCallbackAction | null {
  if (data === "last") return { kind: "refreshList" };

  let match = /^edit:([a-f0-9]{16})$/.exec(data);
  if (match?.[1]) return { kind: "openMenu", id: match[1] };

  match = /^edc:([a-f0-9]{16})$/.exec(data);
  if (match?.[1]) return { kind: "pickCategory", id: match[1] };

  match = /^edcs:([a-f0-9]{16}):(.+)$/.exec(data);
  if (match?.[1] && match[2]) return { kind: "setCategory", id: match[1], account: match[2] };

  match = /^ed([adpn]):([a-f0-9]{16})$/.exec(data);
  if (match?.[1] && match[2]) {
    const fields: Record<string, TxEditField> = {
      a: "amount",
      d: "date",
      p: "payee",
      n: "narration",
    };
    const field = fields[match[1]];
    if (field) return { kind: "promptValue", id: match[2], field };
  }

  match = /^del:([a-f0-9]{16})$/.exec(data);
  if (match?.[1]) return { kind: "confirmDelete", id: match[1] };

  match = /^dely:([a-f0-9]{16})$/.exec(data);
  if (match?.[1]) return { kind: "applyDelete", id: match[1] };

  match = /^edx:([a-f0-9]{16})$/.exec(data);
  if (match?.[1]) return { kind: "close", id: match[1] };

  return null;
}

const TX_CALLBACK_ANSWERS: Record<TxCallbackAction["kind"], string> = {
  refreshList: "Обновляю…",
  close: "Закрываю…",
  openMenu: "Открываю операцию…",
  pickCategory: "Показываю категории…",
  setCategory: "Сохраняю…",
  promptValue: "Жду новое значение…",
  confirmDelete: "Проверяю операцию…",
  applyDelete: "Удаляю…",
};

function txErrorActionDescription(action: TxCallbackAction): string {
  switch (action.kind) {
    case "refreshList":
      return "прочитать ledger.beancount";
    case "applyDelete":
      return "удалить операцию из ledger.beancount";
    default:
      return "изменить операцию в ledger.beancount";
  }
}

function findBlock(ledger: string, id: string): TransactionBlock | undefined {
  return parseTransactionBlocks(ledger).find((item) => item.id === id);
}

async function handleTxCallback(
  action: TxCallbackAction,
  callback: TelegramCallbackQuery,
  env: Env,
  telegram: TelegramClient,
  core: CoreConfig,
): Promise<void> {
  const chatId = callback.message?.chat.id ?? callback.from.id;
  const messageId = callback.message?.message_id;

  await telegram
    .answerCallbackQuery(callback.id, TX_CALLBACK_ANSWERS[action.kind])
    .catch((error: unknown) =>
      logEvent("stage6.callback", "answer_failed", { error: errorSummary(error) }, "warn"),
    );
  logEvent("stage6.callback", "callback_received", {
    action: action.kind,
    ...(action.kind === "refreshList" ? {} : { transactionId: action.id }),
    chatId,
    messageId: messageId ?? null,
  });

  if (action.kind === "close") {
    await editOrSend(telegram, chatId, messageId, EDIT_CANCELLED_MESSAGE, lastOnlyKeyboard());
    return;
  }

  let gh: GitHubClient;
  try {
    gh = getGitHubClient(env);
  } catch (error) {
    logEvent("stage6.callback", "github_config_error", { action: action.kind, error: errorSummary(error) }, "error");
    await editOrSend(
      telegram,
      chatId,
      messageId,
      "⚙️ GitHub не настроен на Worker. Изменения не внесены.",
      lastOnlyKeyboard(),
    );
    return;
  }

  try {
    switch (action.kind) {
      case "refreshList": {
        const ledger = await readLedgerOrInitialize(gh);
        const blocks = parseTransactionBlocks(ledger.content);
        const { text, replyMarkup } = buildLastMessage(blocks, LAST_DEFAULT_LIMIT);
        logEvent("stage5.last", "last_requested", {
          totalTransactions: blocks.length,
          limit: LAST_DEFAULT_LIMIT,
          shown: Math.min(LAST_DEFAULT_LIMIT, blocks.length),
          source: "callback",
        });
        await editOrSend(telegram, chatId, messageId, text, replyMarkup);
        return;
      }
      case "openMenu": {
        const ledger = await readLedgerOrInitialize(gh);
        const block = findBlock(ledger.content, action.id);
        if (!block) {
          logEvent("stage6.edit", "not_found", { action: "open_menu", transactionId: action.id }, "warn");
          await editOrSend(telegram, chatId, messageId, notFoundMessage(), lastOnlyKeyboard());
          return;
        }
        await editOrSend(telegram, chatId, messageId, buildEditMenuMessage(block.transaction), editMenuKeyboard(action.id));
        return;
      }
      case "pickCategory": {
        const ledger = await readLedgerOrInitialize(gh);
        const block = findBlock(ledger.content, action.id);
        if (!block) {
          logEvent("stage6.edit", "not_found", { action: "pick_category", transactionId: action.id }, "warn");
          await editOrSend(telegram, chatId, messageId, notFoundMessage(), lastOnlyKeyboard());
          return;
        }
        const candidates = categoryCandidates(ledger.content, action.id);
        if (!candidates) {
          await editOrSend(
            telegram,
            chatId,
            messageId,
            buildEditRejectedMessage(
              "В операции не найдена категория для изменения.",
              "Вернитесь к меню операции или откройте /last.",
            ),
            editMenuKeyboard(action.id),
          );
          return;
        }
        const options = categoryPickerAccounts(candidates);
        await editOrSend(
          telegram,
          chatId,
          messageId,
          buildCategoryPickerMessage(block.transaction, candidates, options),
          categoryPickerKeyboard(action.id, options),
        );
        return;
      }
      case "promptValue": {
        const ledger = await readLedgerOrInitialize(gh);
        const block = findBlock(ledger.content, action.id);
        if (!block) {
          logEvent("stage6.edit", "not_found", { action: "prompt", field: action.field, transactionId: action.id }, "warn");
          await editOrSend(telegram, chatId, messageId, notFoundMessage(), lastOnlyKeyboard());
          return;
        }
        const today = getDateInTimeZone(new Date(), core.timezone);
        await editOrSend(
          telegram,
          chatId,
          messageId,
          buildEditPromptMessage(block.transaction, action.id, action.field, today),
          promptKeyboard(action.id),
        );
        return;
      }
      case "setCategory": {
        const outcome = await editLedgerTransaction(
          gh,
          action.id,
          (ledger, id) => changeTransactionCategory(ledger, id, action.account),
          { commitMessage: (after) => editCommitMessage("category", after) },
        );
        if (!outcome.ok) {
          logEvent(
            "stage6.edit",
            "edit_not_applied",
            { field: "category", transactionId: action.id, reason: outcome.reason, error: outcome.error },
            "warn",
          );
          if (outcome.reason === "not_found") {
            await editOrSend(telegram, chatId, messageId, notFoundMessage(), lastOnlyKeyboard());
          } else {
            await editOrSend(
              telegram,
              chatId,
              messageId,
              buildEditRejectedMessage(outcome.error, "Выберите другую категорию или откройте /last."),
              editMenuKeyboard(action.id),
            );
          }
          return;
        }
        logEvent("stage6.edit", "edited", {
          field: "category",
          transactionId: outcome.id,
          commitSha: outcome.commitSha,
          attempts: outcome.attempts,
        });
        await editOrSend(
          telegram,
          chatId,
          messageId,
          buildEditSuccessMessage(
            `Категория: ${categoryLabel(action.account)} (${action.account})`,
            outcome.after,
            gh.commitUrl(outcome.commitSha),
            outcome.commitSha,
          ),
          afterEditKeyboard(outcome.id),
        );
        return;
      }
      case "confirmDelete": {
        const ledger = await readLedgerOrInitialize(gh);
        const block = findBlock(ledger.content, action.id);
        if (!block) {
          logEvent("stage6.delete", "not_found", { action: "confirm", transactionId: action.id }, "warn");
          await editOrSend(telegram, chatId, messageId, notFoundMessage(), lastOnlyKeyboard());
          return;
        }
        await editOrSend(telegram, chatId, messageId, buildDeleteConfirmMessage(block.transaction), deleteConfirmKeyboard(action.id));
        return;
      }
      case "applyDelete": {
        const outcome = await deleteLedgerTransaction(gh, action.id);
        if (!outcome.ok) {
          logEvent(
            "stage6.delete",
            "delete_not_applied",
            { transactionId: action.id, reason: outcome.reason, error: outcome.error },
            "warn",
          );
          if (outcome.reason === "not_found") {
            await editOrSend(telegram, chatId, messageId, notFoundMessage(), lastOnlyKeyboard());
          } else {
            await editOrSend(telegram, chatId, messageId, buildDeleteRejectedMessage(outcome.error), lastOnlyKeyboard());
          }
          return;
        }
        logEvent("stage6.delete", "deleted", {
          transactionId: outcome.removedId,
          commitSha: outcome.commitSha,
          attempts: outcome.attempts,
          date: outcome.removed.date,
        });
        await editOrSend(
          telegram,
          chatId,
          messageId,
          buildEditDeleteSuccessMessage(outcome.removed, gh.commitUrl(outcome.commitSha), outcome.commitSha),
          lastOnlyKeyboard("📒 Последние операции"),
        );
        return;
      }
    }
  } catch (error) {
    logEvent(
      "stage6.callback",
      "callback_failed",
      {
        action: action.kind,
        ...(action.kind === "refreshList" ? {} : { transactionId: action.id }),
        error: errorSummary(error),
      },
      "error",
    );
    await editOrSend(
      telegram,
      chatId,
      messageId,
      githubErrorMessage(error, txErrorActionDescription(action)),
      lastOnlyKeyboard(),
    );
  }
}

/**
 * Обрабатывает Reply пользователя на сообщение-подсказку.
 * Правка детерминированная: LLM не вызывается, значение проверяется парсером,
 * затем ledger атомарно обновляется в GitHub (GET → mutate → PUT с sha).
 */
async function handleEditValueReply(
  prompt: EditPromptMarker,
  message: TelegramMessage,
  env: Env,
  telegram: TelegramClient,
  core: CoreConfig,
): Promise<void> {
  const chatId = message.chat.id;
  const input = (message.text ?? "").trim();
  const promptMessageId = message.reply_to_message?.message_id;
  const { id, field } = prompt;

  logEvent("stage6.edit", "reply_received", {
    field,
    transactionId: id.slice(0, 8),
    valueChars: input.length,
  });

  let mutate: (ledger: string, transactionId: string) => TransactionEditResult;
  let changeLabel: string;

  if (field === "amount") {
    const amount = parseAmountInput(input);
    if (amount === null) {
      logEvent("stage6.edit", "input_rejected", { field, transactionId: id.slice(0, 8), reason: "invalid_amount" }, "warn");
      await telegram.sendMessage(chatId, EDIT_INPUT_ERRORS.amount, { parseMode: "HTML" });
      return;
    }
    mutate = (ledger, transactionId) => changeTransactionAmount(ledger, transactionId, amount);
    changeLabel = `Сумма: ${formatRub(amount)}`;
  } else if (field === "date") {
    const date = parseDateInput(input);
    if (date === null) {
      logEvent("stage6.edit", "input_rejected", { field, transactionId: id.slice(0, 8), reason: "invalid_date" }, "warn");
      await telegram.sendMessage(chatId, EDIT_INPUT_ERRORS.date, { parseMode: "HTML" });
      return;
    }
    const today = getDateInTimeZone(new Date(), core.timezone);
    mutate = (ledger, transactionId) => changeTransactionDate(ledger, transactionId, date, { maxDate: today });
    changeLabel = `Дата: ${date}`;
  } else if (field === "payee") {
    const payee = sanitizeSingleLine(input, 120);
    if (!payee) {
      logEvent("stage6.edit", "input_rejected", { field, transactionId: id.slice(0, 8), reason: "empty_payee" }, "warn");
      await telegram.sendMessage(chatId, EDIT_INPUT_ERRORS.payee, { parseMode: "HTML" });
      return;
    }
    mutate = (ledger, transactionId) => changeTransactionPayee(ledger, transactionId, payee);
    changeLabel = "Получатель";
  } else {
    const narration = sanitizeSingleLine(input, 160);
    if (!narration) {
      logEvent("stage6.edit", "input_rejected", { field, transactionId: id.slice(0, 8), reason: "empty_narration" }, "warn");
      await telegram.sendMessage(chatId, EDIT_INPUT_ERRORS.narration, { parseMode: "HTML" });
      return;
    }
    mutate = (ledger, transactionId) => changeTransactionNarration(ledger, transactionId, narration);
    changeLabel = "Описание";
  }

  let gh: GitHubClient;
  try {
    gh = getGitHubClient(env);
  } catch (error) {
    logEvent("stage6.edit", "github_config_error", { field, transactionId: id.slice(0, 8), error: errorSummary(error) }, "error");
    await telegram.sendMessage(chatId, "⚙️ GitHub не настроен на Worker. Изменения не внесены.", { parseMode: "HTML" });
    return;
  }

  let outcome: LedgerEditOutcome;
  try {
    outcome = await editLedgerTransaction(gh, id, (ledger, transactionId) => mutate(ledger, transactionId), {
      commitMessage: (after) => editCommitMessage(field, after),
    });
  } catch (error) {
    logEvent("stage6.edit", "edit_failed", { field, transactionId: id.slice(0, 8), error: errorSummary(error) }, "error");
    await telegram
      .sendMessage(chatId, githubErrorMessage(error, "изменить операцию в ledger.beancount"), {
        parseMode: "HTML",
        replyMarkup: lastOnlyKeyboard(),
      })
      .catch((sendError: unknown) => {
        logEvent("stage6.edit", "error_notification_failed", { error: errorSummary(sendError) }, "error");
      });
    return;
  }

  if (!outcome.ok) {
    if (outcome.reason === "not_found") {
      logEvent("stage6.edit", "not_found", { field, transactionId: id.slice(0, 8) }, "warn");
      await editOrSend(telegram, chatId, promptMessageId, notFoundMessage(), lastOnlyKeyboard());
      return;
    }
    logEvent("stage6.edit", "edit_rejected", { field, transactionId: id.slice(0, 8), error: outcome.error }, "warn");
    await telegram.sendMessage(
      chatId,
      buildEditRejectedMessage(outcome.error, "Ответьте на сообщение с подсказкой другим значением или откройте /last."),
      { parseMode: "HTML", replyMarkup: lastOnlyKeyboard() },
    );
    return;
  }

  logEvent("stage6.edit", "edited", {
    field,
    transactionId: outcome.id,
    commitSha: outcome.commitSha,
    attempts: outcome.attempts,
  });
  await editOrSend(
    telegram,
    chatId,
    promptMessageId,
    buildEditSuccessMessage(changeLabel, outcome.after, gh.commitUrl(outcome.commitSha), outcome.commitSha),
    afterEditKeyboard(outcome.id),
  );
}

// ---------------------------------------------------------------------------
// Callback-кнопки подтверждения (ветка 3)
// ---------------------------------------------------------------------------

function pendingStatusMessage(record: PendingRecord): string {
  switch (record.status) {
    case "confirmed":
      return "✅ Эта заявка уже подтверждена и записана. Повторное нажатие безопасно: дубль не создаётся.";
    case "cancelled":
      return "❌ Эта заявка уже отменена. <code>ledger.beancount</code> не изменён.";
    case "processing":
      return "⏳ Заявка уже обрабатывается. Подождите несколько секунд и проверьте /last.";
    case "expired":
      return "⌛ Срок подтверждения истёк. Отправьте операцию заново.";
    case "pending":
      return "Заявка уже обработана.";
  }
}

async function finalizeCallback(
  telegram: TelegramClient,
  chatId: number,
  messageId: number | undefined,
  html: string,
): Promise<void> {
  if (messageId !== undefined) {
    try {
      await telegram.editMessageText(chatId, messageId, html, {
        parseMode: "HTML",
        replyMarkup: EMPTY_KEYBOARD,
      });
      return;
    } catch (error) {
      logEvent("stage4.callback", "edit_message_failed", { error: errorSummary(error), fallback: "sendMessage" }, "warn");
    }
  }
  try {
    await telegram.sendMessage(chatId, html, { parseMode: "HTML" });
  } catch (error) {
    logEvent("stage4.callback", "final_message_failed", { error: errorSummary(error) }, "error");
  }
}

async function handleCallbackQuery(
  callback: TelegramCallbackQuery,
  env: Env,
  telegram: TelegramClient,
  core: CoreConfig,
): Promise<void> {
  const chatId = callback.message?.chat.id ?? callback.from.id;
  const messageId = callback.message?.message_id;

  if (callback.from.id !== core.allowedUserId) {
    logEvent("stage1.auth", "access_denied", { kind: "callback_query" }, "warn");
    await telegram.answerCallbackQuery(callback.id, "Нет доступа.").catch(() => undefined);
    return;
  }

  const data = callback.data ?? "";
  const parsed = /^(confirm|cancel):([a-f0-9]{24})$/.exec(data);
  if (parsed?.[1] && parsed[2]) {
    const action = parsed[1] as "confirm" | "cancel";
    const pendingId = parsed[2];
    await telegram
      .answerCallbackQuery(callback.id, action === "confirm" ? "Принято, записываю…" : "Отменяю…")
      .catch((error: unknown) => logEvent("stage4.callback", "answer_failed", { error: errorSummary(error) }, "warn"));
    logEvent("stage4.callback", "callback_received", {
      action,
      pendingId,
      chatId,
      messageId: messageId ?? null,
    });

    let gh: GitHubClient;
    try {
      gh = getGitHubClient(env);
    } catch (error) {
      logEvent("stage4.callback", "github_config_error", { error: errorSummary(error) }, "error");
      await finalizeCallback(
        telegram,
        chatId,
        messageId,
        "⚙️ GitHub не настроен на Worker. Запись не выполнена.",
      );
      return;
    }

    try {
      if (action === "confirm") {
        await processConfirmCallback(gh, telegram, core, chatId, messageId, pendingId);
      } else {
        await processCancelCallback(gh, telegram, chatId, messageId, pendingId);
      }
    } catch (error) {
      logEvent("stage4.callback", "callback_failed", { action, pendingId, error: errorSummary(error) }, "error");
      await finalizeCallback(
        telegram,
        chatId,
        messageId,
        githubErrorMessage(error, action === "confirm" ? "подтвердить операцию" : "обработать отмену"),
      );
    }
    return;
  }

  const txAction = parseTxCallback(data);
  if (txAction) {
    await handleTxCallback(txAction, callback, env, telegram, core);
    return;
  }

  logEvent("stage4.callback", "unknown_callback", { dataChars: data.length }, "warn");
  await telegram.answerCallbackQuery(callback.id, "Неизвестное действие.").catch(() => undefined);
}

async function processConfirmCallback(
  gh: GitHubClient,
  telegram: TelegramClient,
  core: CoreConfig,
  chatId: number,
  messageId: number | undefined,
  pendingId: string,
): Promise<void> {
  const found = await getPendingRecord(gh, pendingId);
  if (!found) {
    await finalizeCallback(telegram, chatId, messageId, "⌛ Заявка не найдена. Отправьте операцию заново — файл не изменён.");
    return;
  }

  let record = found.record;
  if (record.status !== "pending") {
    // Повторное/запоздалое нажатие: не редактируем сообщение, чтобы не перезаписать
    // итоговый результат первого обработчика (гонка двойного клика).
    logEvent("stage4.callback", "already_handled", { pendingId, status: record.status, action: "confirm" });
    return;
  }

  if (Date.parse(record.expiresAt) <= Date.now()) {
    try {
      await savePendingRecord(gh, { ...record, status: "expired" }, found.sha, `chore(pending): expire ${pendingId}`);
    } catch (error) {
      logEvent("stage4.callback", "expire_mark_failed", { pendingId, error: errorSummary(error) }, "warn");
    }
    await finalizeCallback(telegram, chatId, messageId, pendingStatusMessage({ ...record, status: "expired" }));
    return;
  }

  // Атомарный «захват» заявки: только один обработчик сможет сменить pending → processing.
  let claimed: { sha: string; commitSha: string };
  try {
    claimed = await savePendingRecord(
      gh,
      { ...record, status: "processing" },
      found.sha,
      `chore(pending): claim ${pendingId}`,
    );
  } catch (error) {
    if (error instanceof GitHubConflictError) {
      // Заявку уже захватил другой обработчик (или отменил пользователь):
      // он сам обновит сообщение, поэтому здесь только фиксируем событие.
      logEvent("stage4.callback", "claim_conflict", { pendingId, action: "confirm" }, "warn");
      return;
    }
    throw error;
  }
  const claimedRecord: PendingRecord = { ...record, status: "processing" };

  let appended;
  try {
    appended = await appendLedgerTransaction(gh, record.transaction);
  } catch (error) {
    logEvent("stage4.callback", "confirm_write_failed", { pendingId, error: errorSummary(error) }, "error");
    // Возвращаем заявке статус pending, чтобы пользователь мог повторить попытку.
    try {
      await savePendingRecord(gh, { ...claimedRecord, status: "pending" }, claimed.sha, `chore(pending): release ${pendingId}`);
    } catch (rollbackError) {
      logEvent("stage4.callback", "pending_release_failed", { pendingId, error: errorSummary(rollbackError) }, "error");
    }
    await finalizeCallback(telegram, chatId, messageId, githubErrorMessage(error, "записать операцию в ledger.beancount"));
    return;
  }

  // Фиксируем подтверждение. Если этот PUT не удался, проводка уже в ledger;
  // повторное нажатие не создаст дубль, т.к. заявка останется в статусе processing.
  try {
    await savePendingRecord(
      gh,
      { ...claimedRecord, status: "confirmed" },
      claimed.sha,
      `chore(pending): confirm ${pendingId}`,
    );
  } catch (error) {
    logEvent("stage4.callback", "pending_confirm_mark_failed", { pendingId, error: errorSummary(error) }, "warn");
  }

  let statsLine = "";
  try {
    const month = getDateInTimeZone(new Date(), core.timezone).slice(0, 7);
    statsLine = buildMiniStatsForLedger(appended.content, record.transaction, month, core);
  } catch (error) {
    logEvent("stage4.callback", "mini_stats_failed", { pendingId, error: errorSummary(error) }, "warn");
  }

  logEvent("stage4.write", "ledger_committed", {
    branch: "confirm_callback",
    written: true,
    pendingId,
    commitSha: appended.commitSha,
    attempts: appended.attempts,
    type: record.transaction.type,
    amount: record.transaction.amount,
    currency: record.transaction.currency,
    targetAccount: record.transaction.target_account,
  });

  record = { ...claimedRecord, status: "confirmed" };
  const html = buildWrittenMessage({
    draft: record.transaction,
    transaction: appended.transaction,
    commitSha: appended.commitSha,
    commitUrl: gh.commitUrl(appended.commitSha),
    statsLine,
    confirmed: true,
  });
  await finalizeCallback(telegram, chatId, messageId, html);
}

async function processCancelCallback(
  gh: GitHubClient,
  telegram: TelegramClient,
  chatId: number,
  messageId: number | undefined,
  pendingId: string,
): Promise<void> {
  const found = await getPendingRecord(gh, pendingId);
  if (!found) {
    await finalizeCallback(telegram, chatId, messageId, "⌛ Заявка не найдена. Файл ledger.beancount не изменён.");
    return;
  }
  const { record, sha } = found;
  if (record.status !== "pending") {
    logEvent("stage4.callback", "already_handled", { pendingId, status: record.status, action: "cancel" });
    return;
  }
  if (Date.parse(record.expiresAt) <= Date.now()) {
    try {
      await savePendingRecord(gh, { ...record, status: "expired" }, sha, `chore(pending): expire ${pendingId}`);
    } catch (error) {
      logEvent("stage4.callback", "expire_mark_failed", { pendingId, error: errorSummary(error) }, "warn");
    }
    await finalizeCallback(telegram, chatId, messageId, pendingStatusMessage({ ...record, status: "expired" }));
    return;
  }

  try {
    await savePendingRecord(gh, { ...record, status: "cancelled" }, sha, `chore(pending): cancel ${pendingId}`);
  } catch (error) {
    if (error instanceof GitHubConflictError) {
      // Параллельно заявку уже подтвердили/захватили — не перезаписываем сообщение.
      logEvent("stage4.callback", "cancel_conflict", { pendingId, action: "cancel" }, "warn");
      return;
    }
    throw error;
  }

  logEvent("stage4.callback", "cancelled", { action: "cancel", pendingId, written: false, status: "cancelled" });
  await finalizeCallback(
    telegram,
    chatId,
    messageId,
    "❌ <b>Запись отменена.</b>\n\n<code>ledger.beancount</code> не изменён. Если операция нужна, отправьте её заново.",
  );
}


