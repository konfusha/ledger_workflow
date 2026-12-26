/**
 * Обёртки над Telegram Bot API: sendMessage, editMessageText, sendPhoto,
 * answerCallbackQuery, sendChatAction, getFile и скачивание файла.
 * Токен никогда не попадает в тексты ошибок и логи.
 */
import { ConfigError, requireEnv, type Env } from "./config";

export interface TelegramConfig {
  token: string;
  apiBaseUrl: string;
}

export function getTelegramConfig(env: Env): TelegramConfig {
  return {
    token: requireEnv(env, "TELEGRAM_BOT_TOKEN"),
    apiBaseUrl: "https://api.telegram.org",
  };
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel" | string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date?: number;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  sticker?: unknown;
  document?: { file_name?: string; mime_type?: string; file_size?: number };
  voice?: unknown;
  audio?: unknown;
  video?: unknown;
  video_note?: unknown;
  animation?: unknown;
  location?: unknown;
  contact?: unknown;
  poll?: unknown;
  dice?: unknown;
  story?: unknown;
  /** Исходное сообщение, на которое отвечает пользователь (Reply). */
  reply_to_message?: TelegramMessage;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  inline_message_id?: string;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  [key: string]: unknown;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface SendMessageOptions {
  parseMode?: "HTML";
  replyMarkup?: InlineKeyboardMarkup;
}

export interface EditMessageOptions {
  parseMode?: "HTML";
  replyMarkup?: InlineKeyboardMarkup;
}

export interface SendPhotoOptions {
  caption?: string;
  parseMode?: "HTML";
  replyMarkup?: InlineKeyboardMarkup;
}

export interface TelegramFile {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_path?: string;
}

/** Ответ getWebhookInfo (без secret_token — Telegram его не возвращает). */
export interface TelegramWebhookInfo {
  url?: string;
  has_custom_certificate?: boolean;
  pending_update_count?: number;
  ip_address?: string;
  last_error_date?: number;
  last_error_message?: string;
  last_synchronization_error_date?: number;
  max_connections?: number;
  allowed_updates?: string[];
}

export class TelegramApiError extends Error {
  readonly method: string;
  readonly status?: number;
  readonly description: string;

  constructor(method: string, description: string, status?: number) {
    super(`Telegram API ${method}: ${description}${status ? ` (HTTP ${status})` : ""}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.status = status;
    this.description = description;
  }
}

interface TelegramEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

const MAX_MESSAGE_LENGTH = 4096;

function splitPlainText(text: string, limit = MAX_MESSAGE_LENGTH): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < Math.floor(limit * 0.6)) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export class TelegramClient {
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: TelegramConfig, fetchImpl: typeof fetch = fetch) {
    if (!config.token || /^CHANGE_ME/i.test(config.token)) {
      throw new ConfigError("Не задан TELEGRAM_BOT_TOKEN.");
    }
    this.token = config.token;
    this.apiBaseUrl = config.apiBaseUrl.replace(/\/+$/, "");
    // В Workers глобальный fetch нельзя вызывать как метод чужого объекта:
    // `this.fetchImpl(...)` даёт "Illegal invocation". Обёртка вызывает его
    // как свободную функцию (this === undefined).
    this.fetchImpl = (input, init) => fetchImpl(input, init);
  }

  private async call<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      throw new TelegramApiError(
        method,
        `сетевая ошибка: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let envelope: TelegramEnvelope<T> | null = null;
    try {
      envelope = (await response.json()) as TelegramEnvelope<T>;
    } catch {
      // Ниже обработаем как некорректный ответ.
    }
    if (!response.ok || !envelope?.ok) {
      const description = envelope?.description ?? "некорректный ответ Telegram";
      throw new TelegramApiError(method, description, envelope?.error_code ?? response.status);
    }
    return envelope.result as T;
  }

  async sendMessage(
    chatId: number,
    text: string,
    options: SendMessageOptions = {},
  ): Promise<TelegramMessage> {
    const chunks = splitPlainText(text);
    let firstMessage: TelegramMessage | null = null;
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index] ?? "";
      const isLast = index === chunks.length - 1;
      const payload: Record<string, unknown> = { chat_id: chatId, text: chunk };
      if (options.parseMode) payload.parse_mode = options.parseMode;
      if (options.replyMarkup && isLast) payload.reply_markup = options.replyMarkup;
      const message = await this.call<TelegramMessage>("sendMessage", payload);
      if (!firstMessage) firstMessage = message;
    }
    if (!firstMessage) throw new TelegramApiError("sendMessage", "пустой текст сообщения");
    return firstMessage;
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    options: EditMessageOptions = {},
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
    };
    if (options.parseMode) payload.parse_mode = options.parseMode;
    if (options.replyMarkup) payload.reply_markup = options.replyMarkup;
    try {
      await this.call<unknown>("editMessageText", payload);
    } catch (error) {
      // Telegram возвращает ошибку, если итоговый текст совпал с уже показанным.
      if (error instanceof TelegramApiError && /message is not modified/i.test(error.description)) return;
      throw error;
    }
  }

  async sendPhoto(chatId: number, photoUrl: string, options: SendPhotoOptions = {}): Promise<TelegramMessage> {
    const payload: Record<string, unknown> = { chat_id: chatId, photo: photoUrl };
    if (options.caption) payload.caption = options.caption.slice(0, 1024);
    if (options.parseMode) payload.parse_mode = options.parseMode;
    if (options.replyMarkup) payload.reply_markup = options.replyMarkup;
    return this.call<TelegramMessage>("sendPhoto", payload);
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string, showAlert = false): Promise<void> {
    const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text) payload.text = text.slice(0, 200);
    if (showAlert) payload.show_alert = true;
    await this.call<boolean>("answerCallbackQuery", payload);
  }

  async sendChatAction(chatId: number, action = "typing"): Promise<void> {
    await this.call<boolean>("sendChatAction", { chat_id: chatId, action });
  }

  async getFile(fileId: string): Promise<TelegramFile> {
    return this.call<TelegramFile>("getFile", { file_id: fileId });
  }

  async setWebhook(
    url: string,
    secretToken: string,
    allowedUpdates: string[] = ["message", "callback_query"],
  ): Promise<boolean> {
    return this.call<boolean>("setWebhook", {
      url,
      secret_token: secretToken,
      allowed_updates: allowedUpdates,
      drop_pending_updates: false,
    });
  }

  async getWebhookInfo(): Promise<TelegramWebhookInfo> {
    return this.call<TelegramWebhookInfo>("getWebhookInfo", {});
  }

  async deleteWebhook(dropPendingUpdates = false): Promise<boolean> {
    return this.call<boolean>("deleteWebhook", { drop_pending_updates: dropPendingUpdates });
  }

  /** Скачивает файл по file_path, полученному из getFile. Проверяет лимит размера. */
  async downloadFile(filePath: string, maxBytes: number): Promise<{ bytes: Uint8Array; mimeType: string }> {
    if (!filePath || filePath.includes("..")) {
      throw new TelegramApiError("downloadFile", "некорректный file_path");
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}/file/bot${this.token}/${filePath}`, { method: "GET" });
    } catch (error) {
      throw new TelegramApiError(
        "downloadFile",
        `сетевая ошибка: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      throw new TelegramApiError("downloadFile", `не удалось скачать файл (HTTP ${response.status})`, response.status);
    }
    const contentLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new TelegramApiError("downloadFile", "файл превышает допустимый размер");
    }
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      throw new TelegramApiError(
        "downloadFile",
        `ошибка чтения файла: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0) throw new TelegramApiError("downloadFile", "Telegram вернул пустой файл");
    if (bytes.byteLength > maxBytes) {
      throw new TelegramApiError("downloadFile", "файл превышает допустимый размер");
    }
    const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const mimeType = contentType.startsWith("image/") ? contentType : "image/jpeg";
    return { bytes, mimeType };
  }
}
