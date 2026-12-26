/**
 * Интеграционные тесты Worker'а: Telegram → GitHub → LLM → GitHub → Telegram.
 * Внешние сервисы замоканы на уровне глобального fetch; Worker и все модули
 * выполняются по-настоящему. Время зафиксировано на 2026-12-25 (Europe/Moscow).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { STARTER_LEDGER, type Env } from "../src/config";
import { parseTransactionBlocks, parseTransactions } from "../src/beancount";
import { createPendingRecord } from "../src/github";
import type { TelegramMessage, TelegramUser } from "../src/telegram";
import { base64DecodeUtf8, base64EncodeUtf8, bytesToBase64 } from "../src/utils";

type Json = Record<string, unknown>;

const WEBHOOK_SECRET = "test_webhook_secret_1234567890";
const BOT_TOKEN = "123456:TEST_BOT_TOKEN";
const GITHUB_TOKEN = "github_test_token_not_real";
const LLM_KEY = "sk-or-test-key-not-real";
const ALLOWED_USER = 42;

const BASE_ENV: Env = {
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  ALLOWED_USER_ID: String(ALLOWED_USER),
  GITHUB_TOKEN,
  GITHUB_OWNER: "student",
  GITHUB_REPO: "ledger",
  GITHUB_BRANCH: "main",
  LLM_PROVIDER: "openrouter",
  LLM_API_KEY: LLM_KEY,
  LLM_TIMEOUT_MS: "5000",
  LLM_MAX_ATTEMPTS: "1",
};

function env(overrides: Partial<Env> = {}): Env {
  return { ...BASE_ENV, ...overrides };
}

const PHOTO_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const PHOTO_DATA_URL = `data:image/jpeg;base64,${bytesToBase64(PHOTO_BYTES)}`;
const PHOTO_FILE_PATH = "/file/bot" + BOT_TOKEN + "/photos/file_1.jpg";
const WEBHOOK_URL = "https://assistant.example/webhook";

/** Копия examples/sample_ledger.beancount: 4 исходные операции за декабрь 2026. */
const SAMPLE_LEDGER = `; ledger.beancount — пример стартового журнала для демонстрации и тестов.
; Скопируйте файл в приватный GitHub-репозиторий как ledger.beancount
; (или создайте его через веб-интерфейс GitHub) до первого запуска бота.
;
; Формат: Beancount 2.x / 3.x. Счета должны быть объявлены директивой open
; раньше даты первой операции. Все суммы — в RUB (operating_currency).
option "title" "Личный учёт студента ИТМО"
option "operating_currency" "RUB"

2020-01-01 open Assets:Bank:Main RUB
2020-01-01 open Assets:Bank:Savings RUB
2020-01-01 open Assets:Cash RUB
2020-01-01 open Income:Scholarship RUB
2020-01-01 open Income:Salary RUB
2020-01-01 open Income:Other RUB
2020-01-01 open Expenses:Cafe RUB
2020-01-01 open Expenses:Groceries RUB
2020-01-01 open Expenses:Transport RUB
2020-01-01 open Expenses:Education RUB
2020-01-01 open Expenses:Entertainment RUB
2020-01-01 open Expenses:Health RUB
2020-01-01 open Expenses:Housing RUB
2020-01-01 open Expenses:Shopping RUB
2020-01-01 open Expenses:Other RUB
2020-01-01 open Equity:Opening-Balances RUB

2026-12-01 * "Начальный остаток" "Перенос остатков на старт учёта"
  Assets:Bank:Main    25000.00 RUB
  Assets:Cash          3000.00 RUB
  Equity:Opening-Balances

2026-12-01 * "ИТМО" "Стипендия за ноябрь"
  Assets:Bank:Main    4500.00 RUB
  Income:Scholarship

2026-12-03 * "ВкусВилл" "Продукты на неделю"
  Expenses:Groceries    1280.50 RUB
  Assets:Bank:Main

2026-12-05 * "ИТМО" "Кофе в кампусе"
  Expenses:Cafe    220.00 RUB
  Assets:Cash
`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface StoredFile {
  content: string;
  sha: string;
  commitSha: string;
}

interface GitHubOp {
  method: "GET" | "PUT";
  path: string;
  message?: string;
  sha?: string;
}

interface TelegramCall {
  method: string;
  payload: Json;
}

type LlmQueueItem = { content: string } | { status: number; body: string };

interface LlmRequest {
  url: string;
  headers: Record<string, string>;
  body: Json;
}

/**
 * In-memory имитация Telegram Bot API, GitHub Contents API и OpenRouter.
 * Хранит файлы GitHub, проверяет sha при PUT, записывает все вызовы
 * и позволяет подставлять заранее заданные ответы LLM.
 */
class Harness {
  files = new Map<string, StoredFile>();
  githubOps: GitHubOp[] = [];
  githubBeforePut: ((path: string, body: Json) => Response | null) | null = null;

  telegramCalls: TelegramCall[] = [];
  telegramMessageId = 1000;
  telegramFailures = new Map<string, number>();
  photoFileSize = 4096;
  downloadStatus = 200;
  fileDownloads: string[] = [];

  llmRequests: LlmRequest[] = [];
  llmQueue: LlmQueueItem[] = [];

  logs: string[] = [];
  private counter = 0;

  constructor() {
    this.seedLedger(SAMPLE_LEDGER);
  }

  private nextFile(content: string): StoredFile {
    this.counter += 1;
    return { content, sha: `sha-${this.counter}`, commitSha: `commit-${this.counter}` };
  }

  setFile(path: string, content: string): StoredFile {
    const stored = this.nextFile(content);
    this.files.set(path, stored);
    return stored;
  }

  seedLedger(content: string): void {
    this.setFile("ledger.beancount", content);
  }

  ledgerContent(): string {
    return this.files.get("ledger.beancount")?.content ?? "";
  }

  failTelegram(method: string, times = 1): void {
    this.telegramFailures.set(method, (this.telegramFailures.get(method) ?? 0) + times);
  }

  queueLlmContent(content: string): void {
    this.llmQueue.push({ content });
  }

  queueLlmHttpError(status: number, body: string): void {
    this.llmQueue.push({ status, body });
  }

  queueExtraction(extraction: Json): void {
    this.queueLlmContent(JSON.stringify(extraction));
  }

  readonly fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    return this.routeFetch(String(input), init);
  });

  private routeFetch(url: string, init: RequestInit): Response {
    const parsed = new URL(url);
    if (parsed.origin === "https://api.telegram.org") return this.handleTelegram(parsed, init);
    if (parsed.origin === "https://api.github.com") return this.handleGitHub(parsed, init);
    if (url === "https://openrouter.ai/api/v1/chat/completions") return this.handleLlm(url, init);
    throw new Error(`Unexpected fetch: ${init.method ?? "GET"} ${url}`);
  }

  private handleTelegram(url: URL, init: RequestInit): Response {
    if (url.pathname.startsWith("/file/bot")) {
      this.fileDownloads.push(url.pathname);
      if (this.downloadStatus !== 200) {
        return new Response("download failed", { status: this.downloadStatus });
      }
      return new Response(PHOTO_BYTES, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    const match = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match?.[1]) throw new Error(`Unexpected Telegram URL: ${url.pathname}`);
    const method = match[1];
    const payload = init.body ? (JSON.parse(String(init.body)) as Json) : {};
    this.telegramCalls.push({ method, payload });

    const failuresLeft = this.telegramFailures.get(method) ?? 0;
    if (failuresLeft > 0) {
      this.telegramFailures.set(method, failuresLeft - 1);
      return jsonResponse({ ok: false, error_code: 500, description: "Internal Server Error" }, 500);
    }

    if (method === "getFile") {
      return jsonResponse({
        ok: true,
        result: {
          file_id: payload.file_id,
          file_unique_id: "unique-photo",
          file_size: this.photoFileSize,
          file_path: "photos/file_1.jpg",
        },
      });
    }
    if (method === "getWebhookInfo") {
      return jsonResponse({
        ok: true,
        result: {
          url: WEBHOOK_URL,
          pending_update_count: 0,
          allowed_updates: ["message", "callback_query"],
        },
      });
    }
    if (method === "sendMessage" || method === "sendPhoto") {
      this.telegramMessageId += 1;
      return jsonResponse({
        ok: true,
        result: {
          message_id: this.telegramMessageId,
          chat: { id: typeof payload.chat_id === "number" ? payload.chat_id : ALLOWED_USER, type: "private" },
          date: 0,
        },
      });
    }
    return jsonResponse({ ok: true, result: true });
  }

  private handleGitHub(url: URL, init: RequestInit): Response {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (headers.Authorization !== `Bearer ${GITHUB_TOKEN}`) {
      return jsonResponse({ message: "Bad credentials" }, 401);
    }
    const prefix = `/repos/${BASE_ENV.GITHUB_OWNER}/${BASE_ENV.GITHUB_REPO}/contents/`;
    if (!url.pathname.startsWith(prefix)) return jsonResponse({ message: "Not Found" }, 404);
    const path = url.pathname
      .slice(prefix.length)
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");

    if (method === "GET") {
      this.githubOps.push({ method: "GET", path });
      const file = this.files.get(path);
      if (!file) return jsonResponse({ message: "Not Found" }, 404);
      return jsonResponse({
        type: "file",
        path,
        sha: file.sha,
        size: new TextEncoder().encode(file.content).length,
        encoding: "base64",
        content: base64EncodeUtf8(file.content).replace(/(.{60})/g, "$1\n"),
      });
    }

    if (method === "PUT") {
      const body = JSON.parse(String(init.body ?? "{}")) as Json;
      const message = String(body.message ?? "");
      const sha = typeof body.sha === "string" ? body.sha : undefined;
      this.githubOps.push({ method: "PUT", path, message, ...(sha ? { sha } : {}) });

      const hookResponse = this.githubBeforePut?.(path, body) ?? null;
      if (hookResponse) return hookResponse;

      const existing = this.files.get(path);
      if (existing && sha !== existing.sha) {
        return jsonResponse({ message: `${path} does not match ${existing.sha}` }, 409);
      }
      if (!existing && sha !== undefined) {
        return jsonResponse({ message: `${path} does not exist (sha given)` }, 422);
      }
      const stored = this.setFile(path, base64DecodeUtf8(String(body.content ?? "")));
      return jsonResponse({ content: { sha: stored.sha, path }, commit: { sha: stored.commitSha } });
    }
    return jsonResponse({ message: "Not Found" }, 404);
  }

  private handleLlm(url: string, init: RequestInit): Response {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = init.body ? (JSON.parse(String(init.body)) as Json) : {};
    this.llmRequests.push({ url, headers, body });
    const next = this.llmQueue.shift();
    if (!next) throw new Error("LLM queue is empty: unexpected LLM call");
    if ("content" in next) {
      return jsonResponse({ choices: [{ message: { role: "assistant", content: next.content } }] });
    }
    return new Response(next.body, { status: next.status, headers: { "content-type": "application/json" } });
  }
}

const fetchWorker = (worker as unknown as { fetch(request: Request, env: Env): Promise<Response> }).fetch.bind(
  worker,
);

function extraction(overrides: Json = {}): Json {
  return {
    is_financial_event: true,
    rejection_reason: null,
    date: "2026-12-25",
    payee: "ИТМО",
    narration: "Кофе",
    type: "expense",
    amount: 220,
    currency: "RUB",
    source_account: "Assets:Bank:Main",
    target_account: "Expenses:Cafe",
    confidence: 0.95,
    missing_fields: [],
    ...overrides,
  };
}

let updateSeq = 100;

function nextUpdateId(): number {
  updateSeq += 1;
  return updateSeq;
}

function messageUpdate(overrides: Partial<TelegramMessage> = {}, from: Partial<TelegramUser> = {}): Json {
  const updateId = nextUpdateId();
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: ALLOWED_USER, is_bot: false, first_name: "Студент", ...from },
      chat: { id: ALLOWED_USER, type: "private" },
      date: 1798198800,
      ...overrides,
    },
  };
}

function callbackUpdate(
  data: string,
  options: { from?: Partial<TelegramUser>; messageId?: number; chatId?: number } = {},
): Json {
  const updateId = nextUpdateId();
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      from: { id: ALLOWED_USER, is_bot: false, first_name: "Студент", ...options.from },
      message: {
        message_id: options.messageId ?? 555,
        chat: { id: options.chatId ?? ALLOWED_USER, type: "private" },
        date: 0,
      },
      data,
    },
  };
}

function photoMessage(caption?: string): Json {
  return messageUpdate({
    photo: [
      { file_id: "small-photo", file_unique_id: "u-small", width: 90, height: 90, file_size: 900 },
      { file_id: "large-photo", file_unique_id: "u-large", width: 800, height: 600, file_size: 4096 },
    ],
    ...(caption !== undefined ? { caption } : {}),
  });
}

function webhookRequest(body: string, secret: string | null = WEBHOOK_SECRET): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (secret !== null) headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
  return new Request(WEBHOOK_URL, { method: "POST", headers, body });
}

function adminRequest(
  action: "set" | "info" | "delete",
  secret: string | null = WEBHOOK_SECRET,
  method = "POST",
): Request {
  const headers: Record<string, string> = {};
  if (secret !== null) headers["X-Admin-Secret"] = secret;
  return new Request(`https://assistant.example/admin/webhook/${action}`, { method, headers });
}

async function postWebhook(
  h: Harness,
  update: Json,
  overrides: Partial<Env> = {},
  secret: string | null = WEBHOOK_SECRET,
): Promise<Response> {
  return fetchWorker(webhookRequest(JSON.stringify(update), secret), env(overrides));
}

async function expectOk(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({ ok: true });
}

function payloadsOf(h: Harness, method: string): Json[] {
  return h.telegramCalls.filter((call) => call.method === method).map((call) => call.payload);
}

function textsOf(h: Harness, method = "sendMessage"): string[] {
  return payloadsOf(h, method).map((payload) => String(payload.text ?? ""));
}

function lastText(h: Harness, method = "sendMessage"): string {
  const texts = textsOf(h, method);
  const text = texts[texts.length - 1];
  expect(text, `ожидался вызов ${method}`).toBeDefined();
  return text ?? "";
}

function allLogs(h: Harness): string {
  return h.logs.join("\n");
}

function expectNoSecretsInLogs(h: Harness): void {
  const logs = allLogs(h);
  expect(logs).not.toContain(BOT_TOKEN);
  expect(logs).not.toContain(GITHUB_TOKEN);
  expect(logs).not.toContain(LLM_KEY);
  expect(logs).not.toContain(WEBHOOK_SECRET);
}

function pendingIdFromPreview(h: Harness): string {
  const payloads = payloadsOf(h, "sendMessage");
  const payload = payloads[payloads.length - 1];
  expect(payload).toBeDefined();
  const markup = payload?.reply_markup as
    | { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
    | undefined;
  const id = markup?.inline_keyboard[0]?.[0]?.callback_data?.replace(/^confirm:/, "");
  expect(id).toMatch(/^[a-f0-9]{24}$/);
  return id ?? "";
}

function parseJsonFile(h: Harness, path: string): Json {
  const file = h.files.get(path);
  expect(file, `файл ${path} должен существовать`).toBeDefined();
  return JSON.parse(file?.content ?? "{}") as Json;
}

function parsePending(h: Harness, id: string): Json {
  return parseJsonFile(h, `.assistant/pending/${id}.json`);
}

function lastPayload(h: Harness, method: string): Json {
  const calls = payloadsOf(h, method);
  const payload = calls[calls.length - 1];
  expect(payload, `ожидался вызов ${method}`).toBeDefined();
  return payload ?? {};
}

function buttonsOf(payload: Json): string[] {
  const markup = payload.reply_markup as
    | { inline_keyboard?: Array<Array<{ callback_data?: string }>> }
    | undefined;
  return (markup?.inline_keyboard ?? []).flat().map((button) => button.callback_data ?? "");
}

function answerTexts(h: Harness): string[] {
  return payloadsOf(h, "answerCallbackQuery").map((payload) => String(payload.text ?? ""));
}

function promptMessage(promptText: string, promptMessageId: number): TelegramMessage {
  return {
    message_id: promptMessageId,
    chat: { id: ALLOWED_USER, type: "private" },
    date: 0,
    text: promptText,
  };
}

function replyUpdate(
  promptText: string,
  promptMessageId: number,
  text: string,
  extra: Partial<TelegramMessage> = {},
): Json {
  return messageUpdate({
    text,
    reply_to_message: promptMessage(promptText, promptMessageId),
    ...extra,
  });
}

function photoReplyUpdate(promptText: string, promptMessageId: number): Json {
  return messageUpdate({
    photo: [
      { file_id: "small-photo", file_unique_id: "u-small", width: 90, height: 90, file_size: 900 },
      { file_id: "large-photo", file_unique_id: "u-large", width: 800, height: 600, file_size: 4096 },
    ],
    reply_to_message: promptMessage(promptText, promptMessageId),
  });
}

function llmMessageContent(h: Harness, index = 0): unknown {
  const body = h.llmRequests[index]?.body;
  const messages = body?.messages as Json[] | undefined;
  return messages?.[1]?.content;
}

function llmSystemPrompt(h: Harness, index = 0): string {
  const body = h.llmRequests[index]?.body;
  const messages = body?.messages as Json[] | undefined;
  return String(messages?.[0]?.content ?? "");
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

let h: Harness;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-25T09:00:00.000Z"));
  h = new Harness();
  vi.stubGlobal("fetch", h.fetchImpl);
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      h.logs.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    });
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("HTTP-роутинг и защита webhook", () => {
  it("GET /health отвечает без внешних вызовов и не раскрывает секреты", async () => {
    const response = await fetchWorker(new Request("https://assistant.example/health"), env());
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body).toMatchObject({ status: "ok", service: "beancount-ai-assistant" });
    expect(typeof body.time).toBe("string");
    const serialized = JSON.stringify(body);
    for (const secret of [BOT_TOKEN, GITHUB_TOKEN, LLM_KEY, WEBHOOK_SECRET]) {
      expect(serialized).not.toContain(secret);
    }
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("неизвестный путь даёт 404, а GET /webhook — 405", async () => {
    const notFound = await fetchWorker(new Request("https://assistant.example/unknown"), env());
    expect(notFound.status).toBe(404);
    const wrongMethod = await fetchWorker(new Request(WEBHOOK_URL, { method: "GET" }), env());
    expect(wrongMethod.status).toBe(405);
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("webhook без секрета или с неверным секретом возвращает 401 и не вызывает Telegram/GitHub/LLM", async () => {
    const update = messageUpdate({ text: "/start" });
    const withoutSecret = await postWebhook(h, update, {}, null);
    expect(withoutSecret.status).toBe(401);
    await expect(withoutSecret.json()).resolves.toEqual({ ok: false, error: "Unauthorized" });

    const wrongSecret = await postWebhook(h, update, {}, "totally-wrong-secret");
    expect(wrongSecret.status).toBe(401);

    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(allLogs(h)).toContain('"event":"rejected_secret"');
  });

  it("битый JSON и payload без update_id отклоняются с 400 без внешних вызовов", async () => {
    const broken = await fetchWorker(webhookRequest("{not valid json"), env());
    expect(broken.status).toBe(400);
    await expect(broken.json()).resolves.toEqual({ ok: false, error: "Invalid JSON" });

    const withoutUpdateId = await fetchWorker(webhookRequest(JSON.stringify({ message: { text: "/start" } })), env());
    expect(withoutUpdateId.status).toBe(400);
    await expect(withoutUpdateId.json()).resolves.toEqual({ ok: false, error: "Invalid update" });

    const badUpdateId = await fetchWorker(webhookRequest(JSON.stringify({ update_id: "abc" })), env());
    expect(badUpdateId.status).toBe(400);

    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("чужой пользователь, бот, групповой чат и неподдерживаемый тип update игнорируются молча", async () => {
    const foreign = await postWebhook(h, messageUpdate({ text: "/start" }, { id: 777 }));
    await expectOk(foreign);

    const fromBot = await postWebhook(h, messageUpdate({ text: "/start" }, { id: ALLOWED_USER, is_bot: true }));
    await expectOk(fromBot);

    const groupMessage = messageUpdate({
      text: "/start",
      chat: { id: -100123456, type: "group" },
    });
    await expectOk(await postWebhook(h, groupMessage));

    const editedMessage = messageUpdate({ text: "Кофе 220" }).message;
    await expectOk(await postWebhook(h, { update_id: nextUpdateId(), edited_message: editedMessage }));

    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.telegramCalls).toHaveLength(0);
    expect(h.githubOps).toHaveLength(0);
    expect(h.llmRequests).toHaveLength(0);

    const logs = allLogs(h);
    expect(logs).toContain('"event":"access_denied"');
    expect(logs).toContain('"event":"non_private_chat_ignored"');
    expect(logs).toContain('"reason":"unsupported_update_type"');
  });

  it("при внутренней ошибке Telegram webhook всё равно отвечает 200, чтобы не провоцировать ретраи", async () => {
    h.failTelegram("sendMessage", 1);
    const response = await postWebhook(h, messageUpdate({ text: "/start" }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });

    const sent = textsOf(h, "sendMessage");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("Внутренняя ошибка при обработке сообщения");
    expect(allLogs(h)).toContain('"event":"unhandled_update_error"');
    expect(h.githubOps).toHaveLength(0);
    expect(h.llmRequests).toHaveLength(0);
  });

  it("admin webhook: GET → 405, без/с неверным X-Admin-Secret → 401, внешних вызовов нет", async () => {
    const wrongMethod = await fetchWorker(adminRequest("set", WEBHOOK_SECRET, "GET"), env());
    expect(wrongMethod.status).toBe(405);

    for (const action of ["set", "info", "delete"] as const) {
      const missing = await fetchWorker(adminRequest(action, null), env());
      expect(missing.status).toBe(401);
      await expect(missing.json()).resolves.toEqual({ ok: false, error: "Unauthorized" });

      const wrong = await fetchWorker(adminRequest(action, "wrong-admin-secret"), env());
      expect(wrong.status).toBe(401);
      expect(JSON.stringify(await wrong.json())).not.toContain("wrong-admin-secret");
    }

    const noSecretConfigured = await fetchWorker(
      adminRequest("info", WEBHOOK_SECRET),
      env({ TELEGRAM_WEBHOOK_SECRET: "" }),
    );
    expect(noSecretConfigured.status).toBe(500);
    await expect(noSecretConfigured.json()).resolves.toEqual({ ok: false, error: "Server misconfigured" });

    expect(h.fetchImpl).not.toHaveBeenCalled();
    const logs = allLogs(h);
    expect(logs).not.toContain(WEBHOOK_SECRET);
    expect(logs).not.toContain("wrong-admin-secret");
  });

  it("admin /set регистрирует webhook Worker'а: URL из origin, secret_token из env, без утечки секрета", async () => {
    const response = await fetchWorker(adminRequest("set"), env());
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body).toMatchObject({
      ok: true,
      action: "set",
      result: true,
      url: "https://assistant.example/webhook",
    });
    expect(JSON.stringify(body)).not.toContain(WEBHOOK_SECRET);
    expect(JSON.stringify(body)).not.toContain(BOT_TOKEN);

    expect(h.telegramCalls).toEqual([
      {
        method: "setWebhook",
        payload: {
          url: "https://assistant.example/webhook",
          secret_token: WEBHOOK_SECRET,
          allowed_updates: ["message", "callback_query"],
          drop_pending_updates: false,
        },
      },
    ]);
    expect(h.llmRequests).toHaveLength(0);
    expect(h.githubOps).toHaveLength(0);
    expect(allLogs(h)).not.toContain(WEBHOOK_SECRET);
    expect(allLogs(h)).not.toContain(BOT_TOKEN);
  });

  it("admin /info и /delete вызывают getWebhookInfo и deleteWebhook без лишних параметров", async () => {
    const infoResponse = await fetchWorker(adminRequest("info"), env());
    expect(infoResponse.status).toBe(200);
    await expect(infoResponse.json()).resolves.toEqual({
      ok: true,
      action: "info",
      result: {
        url: WEBHOOK_URL,
        pending_update_count: 0,
        allowed_updates: ["message", "callback_query"],
      },
    });

    const deleteResponse = await fetchWorker(adminRequest("delete"), env());
    expect(deleteResponse.status).toBe(200);
    await expect(deleteResponse.json()).resolves.toEqual({
      ok: true,
      action: "delete",
      result: true,
    });

    expect(h.telegramCalls).toEqual([
      { method: "getWebhookInfo", payload: {} },
      { method: "deleteWebhook", payload: { drop_pending_updates: false } },
    ]);
  });

  it("admin webhook при ошибке Telegram отвечает 502 с описанием, но без токена и секрета", async () => {
    h.failTelegram("setWebhook", 1);
    const response = await fetchWorker(adminRequest("set"), env());
    expect(response.status).toBe(502);
    const body = (await response.json()) as Json;
    expect(body).toMatchObject({ ok: false, error: "Telegram API error", description: "Internal Server Error" });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(BOT_TOKEN);
    expect(serialized).not.toContain(WEBHOOK_SECRET);
    expect(allLogs(h)).toContain('"event":"failed"');
    expect(allLogs(h)).not.toContain(BOT_TOKEN);
    expect(allLogs(h)).not.toContain(WEBHOOK_SECRET);
  });

  it("клиенты вызывают fetch без привязки к объекту (в Workers иначе Illegal invocation)", async () => {
    const requestedUrls: string[] = [];
    // Имитация runtime Workers: глобальный fetch падает, если this — не undefined/globalThis,
    // то есть если его вызвали как метод клиента (this.fetchImpl(...)).
    const strictFetch = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      if (this !== undefined) {
        return Promise.reject(
          new TypeError("Illegal invocation: function called with incorrect `this` reference"),
        );
      }
      requestedUrls.push(String(input));
      return h.fetchImpl(input, init);
    };
    vi.stubGlobal("fetch", strictFetch);

    // TelegramClient (admin setWebhook)
    const admin = await fetchWorker(adminRequest("set"), env());
    expect(admin.status).toBe(200);
    await expectOk(admin);

    // TelegramClient + GitHubClient (/stats)
    await expectOk(await postWebhook(h, messageUpdate({ text: "/stats" })));

    // TelegramClient + GitHubClient + LLM (обычная операция)
    h.queueExtraction(extraction());
    await expectOk(await postWebhook(h, messageUpdate({ text: "Кофе 220" })));

    expect(requestedUrls.some((url) => url.endsWith("/setWebhook"))).toBe(true);
    expect(requestedUrls.some((url) => url.includes("api.github.com"))).toBe(true);
    expect(requestedUrls).toContain("https://openrouter.ai/api/v1/chat/completions");
    expect(h.llmRequests).toHaveLength(1);
    expect(allLogs(h)).not.toContain("Illegal invocation");
    expectNoSecretsInLogs(h);
  });
});

describe("Команды /start, /help, /stats, /income, /last", () => {
  it("/start и /help отвечают справкой, неизвестная команда — подсказкой; LLM и GitHub не нужны", async () => {
    await expectOk(await postWebhook(h, messageUpdate({ text: "/start" })));
    const startPayload = payloadsOf(h, "sendMessage")[0];
    expect(startPayload?.parse_mode).toBe("HTML");
    const startText = lastText(h);
    expect(startText).toContain("AI-ассистент личного учёта Beancount");
    expect(startText).toContain("Пришлите операцию текстом или фото чека / скриншота банка");
    expect(startText).toContain("/stats");
    expect(startText).toContain("/income");
    expect(startText).toContain("/last");
    expect(startText).toContain("/help");

    // Команда с @username бота тоже распознаётся.
    await expectOk(await postWebhook(h, messageUpdate({ text: "/help@my_accounting_bot" })));
    const helpText = lastText(h);
    expect(helpText).toContain("Как я работаю");
    expect(helpText).toContain("/income");
    expect(helpText).toContain("0.75");
    expect(helpText).toContain("5000");

    await expectOk(await postWebhook(h, messageUpdate({ text: "/unknown" })));
    expect(lastText(h)).toBe("Неизвестная команда. Доступны: /start, /help, /stats, /income, /last.");

    expect(h.githubOps).toHaveLength(0);
    expect(h.llmRequests).toHaveLength(0);
    expect(h.fetchImpl).toHaveBeenCalledTimes(3); // только sendMessage
  });

  it("/stats за декабрь 2026 строит QuickChart-диаграмму и сводку по sample-ledger", async () => {
    await expectOk(await postWebhook(h, messageUpdate({ text: "/stats" })));

    expect(h.llmRequests).toHaveLength(0);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual(["GET ledger.beancount"]);

    const photos = payloadsOf(h, "sendPhoto");
    expect(photos).toHaveLength(1);
    expect(photos[0]?.caption).toBe("📊 Расходы за декабрь 2026");
    expect(photos[0]?.parse_mode).toBe("HTML");

    const photoUrl = new URL(String(photos[0]?.photo));
    expect(`${photoUrl.origin}${photoUrl.pathname}`).toBe("https://quickchart.io/chart");
    expect(photoUrl.searchParams.get("version")).toBe("4");
    expect(photoUrl.searchParams.get("format")).toBe("png");
    expect(photoUrl.searchParams.get("backgroundColor")).toBe("white");
    expect(photoUrl.searchParams.get("width")).toBe("800");

    const chart = JSON.parse(photoUrl.searchParams.get("chart") ?? "{}") as {
      type: string;
      data: { labels: string[]; datasets: Array<{ data: number[] }> };
      options: { indexAxis: string; plugins: { title: { text: string } } };
    };
    expect(chart.type).toBe("bar");
    expect(chart.options.indexAxis).toBe("y");
    expect(chart.options.plugins.title.text).toBe("Расходы за декабрь 2026");
    expect(chart.data.labels).toEqual(["Продукты", "Кафе и перекусы"]);
    expect(chart.data.datasets[0]?.data).toEqual([1280.5, 220]);

    const summary = lastText(h);
    expect(summary).toContain("📊 <b>Расходы за декабрь 2026</b>");
    expect(summary).toContain("Всего: <b>1 500,50 ₽</b> · 2 операции");
    expect(summary).toContain("• Продукты — <b>1 280,50 ₽</b> (85,3%)");
    expect(summary).toContain("• Кафе и перекусы — <b>220,00 ₽</b> (14,7%)");
    // В конце — доходы, баланс и детерминированный совет.
    expect(summary).toContain("Доходы за месяц: <b>4 500,00 ₽</b>");
    expect(summary).toContain("Баланс (доходы − расходы): <b>+2 999,50 ₽</b>");
    expect(summary).toContain("💡 <b>Совет</b>");
    expect(summary).toContain("Хороший баланс");
    // Доходы и начальные остатки не попадают в расходную статистику.
    expect(summary).not.toContain("Стипендия");
    expect(summary).not.toContain("Начальный остаток");
  });

  it("/income за декабрь 2026 показывает доходы по статьям, расходы, баланс и совет", async () => {
    await expectOk(await postWebhook(h, messageUpdate({ text: "/income" })));

    expect(h.llmRequests).toHaveLength(0);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual(["GET ledger.beancount"]);
    expect(payloadsOf(h, "sendPhoto")).toHaveLength(0);

    const summary = lastText(h);
    expect(summary).toContain("💰 <b>Доходы за декабрь 2026</b>");
    expect(summary).toContain("Всего: <b>4 500,00 ₽</b> · 1 операция");
    expect(summary).toContain("• Стипендия — <b>4 500,00 ₽</b> (100,0%)");
    expect(summary).toContain("Расходы за месяц: <b>1 500,50 ₽</b>");
    expect(summary).toContain("Баланс (доходы − расходы): <b>+2 999,50 ₽</b>");
    expect(summary).toContain("💡 <b>Совет</b>");
    expect(summary).toContain("Хороший баланс");
    expect(summary).not.toContain("Начальный остаток");
  });

  it("/income без доходов сообщает об этом и при наличии расходов добавляет предупреждение", async () => {
    h.seedLedger(STARTER_LEDGER);
    await expectOk(await postWebhook(h, messageUpdate({ text: "/income" })));
    expect(payloadsOf(h, "sendPhoto")).toHaveLength(0);
    expect(lastText(h)).toBe("💰 За декабрь 2026 доходов в <code>ledger.beancount</code> пока нет.");

    const expenseOnly = `${STARTER_LEDGER}
2026-12-05 * "ИТМО" "Кофе в кампусе"
  Expenses:Cafe    220.00 RUB
  Assets:Bank:Main
`;
    h.seedLedger(expenseOnly);
    await expectOk(await postWebhook(h, messageUpdate({ text: "/income" })));
    const summary = lastText(h);
    expect(summary).toContain("💰 За декабрь 2026 доходов в <code>ledger.beancount</code> пока нет.");
    expect(summary).toContain("Расходы за месяц: <b>220,00 ₽</b>");
    expect(summary).toContain("Баланс (доходы − расходы): <b>−220,00 ₽</b>");
    expect(summary).toContain("Доходов за этот месяц в журнале нет");
    expect(summary).toContain("добавьте их в журнал");
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("/stats без расходов, но с доходом показывает доход, баланс и совет без диаграммы", async () => {
    h.seedLedger(`${STARTER_LEDGER}
2026-12-01 * "ИТМО" "Стипендия"
  Assets:Bank:Main    4500.00 RUB
  Income:Scholarship
`);
    await expectOk(await postWebhook(h, messageUpdate({ text: "/stats" })));
    expect(payloadsOf(h, "sendPhoto")).toHaveLength(0);
    const summary = lastText(h);
    expect(summary).toContain("📊 За декабрь 2026 расходов в <code>ledger.beancount</code> пока нет.");
    expect(summary).toContain("Доходы за месяц: <b>4 500,00 ₽</b>");
    expect(summary).toContain("Баланс (доходы − расходы): <b>+4 500,00 ₽</b>");
    expect(summary).toContain("Расходов за месяц нет");
    expect(h.llmRequests).toHaveLength(0);
  });

  it("/stats без расходов за текущий месяц не отправляет диаграмму", async () => {
    h.seedLedger(STARTER_LEDGER);
    await expectOk(await postWebhook(h, messageUpdate({ text: "/stats" })));

    expect(payloadsOf(h, "sendPhoto")).toHaveLength(0);
    expect(lastText(h)).toBe("📊 За декабрь 2026 расходов в <code>ledger.beancount</code> пока нет.");
    expect(h.llmRequests).toHaveLength(0);
  });

  it("/stats при отсутствии ledger создаёт стартовый ledger и сообщает об отсутствии расходов", async () => {
    h.files.clear();
    await expectOk(await postWebhook(h, messageUpdate({ text: "/stats" })));

    expect(h.ledgerContent()).toBe(STARTER_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      "PUT ledger.beancount",
    ]);
    expect(payloadsOf(h, "sendPhoto")).toHaveLength(0);
    expect(lastText(h)).toContain("расходов в <code>ledger.beancount</code> пока нет");
  });

  it("/last показывает последние записи в обратном хронологическом порядке", async () => {
    await expectOk(await postWebhook(h, messageUpdate({ text: "/last" })));

    expect(h.llmRequests).toHaveLength(0);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual(["GET ledger.beancount"]);

    const text = lastText(h);
    expect(text).toContain("📒 <b>Последние записи в ledger.beancount</b>");
    const expectedBlocks = [
      "2026-12-05 * &quot;ИТМО&quot; &quot;Кофе в кампусе&quot;",
      "2026-12-03 * &quot;ВкусВилл&quot; &quot;Продукты на неделю&quot;",
      "2026-12-01 * &quot;ИТМО&quot; &quot;Стипендия за ноябрь&quot;",
      "2026-12-01 * &quot;Начальный остаток&quot; &quot;Перенос остатков на старт учёта&quot;",
    ];
    for (const block of expectedBlocks) expect(text).toContain(`<pre>${block}`);
    let previousIndex = -1;
    for (const block of expectedBlocks) {
      const index = text.indexOf(block);
      expect(index, `блок «${block}» должен быть в сообщении`).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  });

  it("/last на пустом ledger сообщает об отсутствии транзакций", async () => {
    h.seedLedger(STARTER_LEDGER);
    await expectOk(await postWebhook(h, messageUpdate({ text: "/last" })));
    expect(lastText(h)).toBe("📒 В <code>ledger.beancount</code> пока нет транзакций.");
  });
});

describe("Этапы 1–4: стандартная запись (ветка 4)", () => {
  it("текст «Шаверма и чай у метро 340р» → Expenses:Cafe, запись в GitHub и мини-статистика", async () => {
    h.queueExtraction(
      extraction({
        payee: "Шаверма у метро",
        narration: "Шаверма и чай",
        amount: 340,
        target_account: "Expenses:Cafe",
        confidence: 0.95,
      }),
    );

    const response = await postWebhook(h, messageUpdate({ text: "Шаверма и чай у метро 340р" }));
    await expectOk(response);

    // --- LLM: один запрос, счета и дата из Worker'а, без изображения ---
    expect(h.llmRequests).toHaveLength(1);
    const llmRequest = h.llmRequests[0];
    expect(llmRequest?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(llmRequest?.headers.Authorization).toBe(`Bearer ${LLM_KEY}`);
    expect(llmRequest?.body).toMatchObject({
      model: "qwen/qwen2.5-vl-72b-instruct:free",
      temperature: 0.1,
      stream: false,
    });
    const systemPrompt = llmSystemPrompt(h);
    expect(systemPrompt).toContain("Текущая дата: 2026-12-25");
    expect(systemPrompt).toContain("Europe/Moscow");
    expect(systemPrompt).toContain("Expenses:Cafe — кафе, кофейни");
    expect(systemPrompt).toContain("Income:Scholarship");
    expect(systemPrompt).toContain("Equity:Opening-Balances");
    const userContent = llmMessageContent(h);
    expect(typeof userContent).toBe("string");
    expect(String(userContent)).toContain("Режим входа: текст.");
    expect(String(userContent)).toContain("Текст пользователя: «Шаверма и чай у метро 340р»");
    expect(String(userContent)).toContain("Текущая дата: 2026-12-25");

    // --- Telegram: typing, затем итог с проводкой, мини-статистикой и ссылкой на коммит ---
    expect(h.telegramCalls.map((call) => call.method)).toEqual(["sendChatAction", "sendMessage"]);
    expect(h.telegramCalls[0]?.payload).toEqual({ chat_id: ALLOWED_USER, action: "typing" });
    const sent = payloadsOf(h, "sendMessage")[0];
    expect(sent?.parse_mode).toBe("HTML");
    expect(sent?.reply_markup).toBeUndefined();
    const text = lastText(h);
    expect(text).toContain("✅ <b>Запись добавлена в ledger.beancount</b>");
    expect(text).toContain("2026-12-25 * &quot;Шаверма у метро&quot; &quot;Шаверма и чай&quot;");
    expect(text).toContain("Expenses:Cafe    340.00 RUB");
    expect(text).toContain("Assets:Bank:Main");
    expect(text).toContain("📈 <b>Кафе и перекусы</b> за декабрь 2026: <b>560,00 ₽</b> (2 операции).");
    expect(text).toContain('<a href="https://github.com/student/ledger/commit/commit-');
    expect(text).not.toContain("Подтверждено и записано");

    // --- GitHub: GET для счетов, затем атомарный GET→PUT с sha; без файлов заявки ---
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      "GET ledger.beancount",
      "PUT ledger.beancount",
    ]);
    expect(h.githubOps[2]?.sha).toBe("sha-1");
    expect(h.githubOps[2]?.message).toBe("feat(ledger): add expense 340.00 RUB — Шаверма у метро");
    expect([...h.files.keys()].filter((path) => path.startsWith(".assistant/"))).toEqual([]);
    const stored = h.ledgerContent();
    expect(stored).toContain(
      '2026-12-25 * "Шаверма у метро" "Шаверма и чай"\n  Expenses:Cafe    340.00 RUB\n  Assets:Bank:Main\n',
    );
    expect(parseTransactions(stored)).toHaveLength(5);

    // --- Логи: этапы видны, секретов нет ---
    const logs = allLogs(h);
    expect(logs).toContain("stage2.ledger");
    expect(logs).toContain("stage2.llm");
    expect(logs).toContain("stage3.validation");
    expect(logs).toContain('"branch":"write"');
    expect(logs).toContain("stage4.write");
    expectNoSecretsInLogs(h);
  });

  it("фото + подпись (скриншот Инвитро): getFile → download → base64 data URL → LLM → запись", async () => {
    h.queueExtraction(
      extraction({
        payee: "Инвитро",
        narration: "Анализы",
        amount: 1590,
        target_account: "Expenses:Health",
        confidence: 0.93,
      }),
    );

    const response = await postWebhook(
      h,
      photoMessage("Сдал анализы в Инвитро, 1 590 ₽, оплатил картой"),
    );
    await expectOk(response);

    // Этап 1: выбран самый большой размер фото, файл скачан по file_path.
    expect(h.telegramCalls.map((call) => call.method)).toEqual(["getFile", "sendChatAction", "sendMessage"]);
    expect(payloadsOf(h, "getFile")[0]?.file_id).toBe("large-photo");
    expect(h.fileDownloads).toEqual([PHOTO_FILE_PATH]);

    // Этап 2: мультимодальное сообщение с data URL.
    const parts = llmMessageContent(h) as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(Array.isArray(parts)).toBe(true);
    expect(parts).toHaveLength(2);
    expect(parts[0]?.type).toBe("text");
    expect(parts[0]?.text).toContain("Режим входа: фото + подпись.");
    expect(parts[0]?.text).toContain(
      "Подпись пользователя к изображению: «Сдал анализы в Инвитро, 1 590 ₽, оплатил картой»",
    );
    expect(parts[1]).toEqual({ type: "image_url", image_url: { url: PHOTO_DATA_URL } });
    expect(PHOTO_DATA_URL.startsWith("data:image/jpeg;base64,")).toBe(true);

    // Этап 4: запись и мини-статистика по категории «Здоровье».
    const text = lastText(h);
    expect(text).toContain("✅ <b>Запись добавлена в ledger.beancount</b>");
    expect(text).toContain("2026-12-25 * &quot;Инвитро&quot; &quot;Анализы&quot;");
    expect(text).toContain("Expenses:Health    1590.00 RUB");
    expect(text).toContain("📈 <b>Здоровье</b> за декабрь 2026: <b>1 590,00 ₽</b> (1 операция).");
    expect(h.githubOps[2]?.message).toBe("feat(ledger): add expense 1590.00 RUB — Инвитро");
    const stored = h.ledgerContent();
    expect(stored).toContain('2026-12-25 * "Инвитро" "Анализы"');
    expect(parseTransactions(stored)).toHaveLength(5);
    expectNoSecretsInLogs(h);
  });

  it("фото без подписи (чек ВкусВилл): LLM получает изображение и режим photo_only", async () => {
    h.queueExtraction(
      extraction({
        payee: "ВкусВилл",
        narration: "Продукты",
        amount: 1240,
        target_account: "Expenses:Groceries",
        confidence: 0.9,
      }),
    );

    await expectOk(await postWebhook(h, photoMessage()));

    expect(h.telegramCalls.map((call) => call.method)).toEqual(["getFile", "sendChatAction", "sendMessage"]);
    expect(h.fileDownloads).toEqual([PHOTO_FILE_PATH]);

    const parts = llmMessageContent(h) as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts[0]?.type).toBe("text");
    expect(parts[0]?.text).toContain("Режим входа: только фото (без подписи).");
    expect(parts[0]?.text).toContain("Подписи нет");
    expect(parts[1]).toEqual({ type: "image_url", image_url: { url: PHOTO_DATA_URL } });

    const text = lastText(h);
    expect(text).toContain("2026-12-25 * &quot;ВкусВилл&quot; &quot;Продукты&quot;");
    expect(text).toContain("Expenses:Groceries    1240.00 RUB");
    expect(text).toContain("📈 <b>Продукты</b> за декабрь 2026: <b>2 520,50 ₽</b> (2 операции).");
    expect(h.githubOps[2]?.message).toBe("feat(ledger): add expense 1240.00 RUB — ВкусВилл");
    expect(h.ledgerContent()).toContain("Expenses:Groceries    1240.00 RUB");
    expectNoSecretsInLogs(h);
  });

  it("слишком большое фото и ошибка скачивания отклоняются до LLM и не трогают ledger", async () => {
    h.photoFileSize = 2 * 1024 * 1024;
    await expectOk(await postWebhook(h, photoMessage("чек"), { MAX_IMAGE_MB: "1" }));

    expect(h.llmRequests).toHaveLength(0);
    expect(h.githubOps).toHaveLength(0);
    expect(h.fileDownloads).toHaveLength(0);
    expect(h.telegramCalls.map((call) => call.method)).toEqual(["getFile", "sendMessage"]);
    expect(lastText(h)).toContain("Фото слишком большое для анализа");
    expect(lastText(h)).toContain("Файл ledger.beancount не изменён.");

    h.photoFileSize = 4096;
    h.downloadStatus = 500;
    await expectOk(await postWebhook(h, photoMessage("чек")));

    expect(h.llmRequests).toHaveLength(0);
    expect(h.githubOps).toHaveLength(0);
    expect(h.fileDownloads).toEqual([PHOTO_FILE_PATH]);
    expect(lastText(h)).toContain("Не удалось скачать фото из Telegram");
    expect(lastText(h)).toContain("Файл ledger.beancount не изменён.");
  });
});

const INCOME_EXTRACTION = {
  payee: "ИТМО",
  narration: "Стипендия",
  type: "income",
  amount: 4500,
  target_account: "Income:Scholarship",
  confidence: 0.96,
};

describe("Ветка 3: подтверждение (inline-кнопки, callback, идемпотентность)", () => {
  it("доход 4500 → заявка и кнопки; подтверждение записывает доход; повторное нажатие не создаёт дубль", async () => {
    h.queueExtraction(extraction(INCOME_EXTRACTION));
    await expectOk(await postWebhook(h, messageUpdate({ text: "Пришла стипендия 4500" })));

    // До подтверждения ledger не изменён, создана только заявка в .assistant/pending.
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.telegramCalls.map((call) => call.method)).toEqual(["sendChatAction", "sendMessage"]);
    const preview = payloadsOf(h, "sendMessage")[0];
    expect(preview?.parse_mode).toBe("HTML");
    const previewText = String(preview?.text ?? "");
    expect(previewText).toContain("⚠️ <b>Нужно подтверждение перед записью</b>");
    expect(previewText).toContain("• Это поступление (доход) — требуется подтверждение.");
    expect(previewText).toContain("2026-12-25 * &quot;ИТМО&quot; &quot;Стипендия&quot;");
    expect(previewText).toContain("Income:Scholarship    -4500.00 RUB");
    expect(previewText).toContain("Assets:Bank:Main");
    expect(previewText).toContain("<b>Тип:</b> доход · <b>Сумма:</b> 4 500,00 ₽");
    expect(previewText).toContain("<b>Уверенность ИИ:</b> 96%");
    expect(previewText).toContain("Записать операцию в GitHub новым коммитом?");

    const id = pendingIdFromPreview(h);
    expect(preview?.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "✅ Записать в GitHub", callback_data: `confirm:${id}` },
          { text: "❌ Отмена", callback_data: `cancel:${id}` },
        ],
      ],
    });

    const pendingPath = `.assistant/pending/${id}.json`;
    const pending = parsePending(h, id);
    expect(pending).toMatchObject({
      version: 1,
      id,
      status: "pending",
      telegramChatId: ALLOWED_USER,
      telegramMessageId: null,
    });
    expect(pending.transaction).toEqual({
      date: "2026-12-25",
      payee: "ИТМО",
      narration: "Стипендия",
      type: "income",
      amount: 4500,
      currency: "RUB",
      source_account: "Assets:Bank:Main",
      target_account: "Income:Scholarship",
    });
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      `PUT ${pendingPath}`,
    ]);
    expect(h.files.get(pendingPath)?.sha).toBe("sha-2");
    expect(h.llmRequests).toHaveLength(1);

    // --- Нажатие «✅ Записать в GitHub» ---
    await expectOk(await postWebhook(h, callbackUpdate(`confirm:${id}`, { messageId: 555 })));

    const answers = payloadsOf(h, "answerCallbackQuery");
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ text: "Принято, записываю…" });

    expect(h.githubOps.slice(2).map((op) => `${op.method} ${op.path}`)).toEqual([
      `GET ${pendingPath}`,
      `PUT ${pendingPath}`,
      "GET ledger.beancount",
      "PUT ledger.beancount",
      `PUT ${pendingPath}`,
    ]);
    expect(h.githubOps[3]?.message).toBe(`chore(pending): claim ${id}`);
    expect(h.githubOps[5]?.message).toBe("feat(ledger): add income 4500.00 RUB — ИТМО");
    expect(h.githubOps[6]?.message).toBe(`chore(pending): confirm ${id}`);
    expect(parsePending(h, id).status).toBe("confirmed");

    const stored = h.ledgerContent();
    expect(stored).toContain(
      '2026-12-25 * "ИТМО" "Стипендия"\n  Income:Scholarship    -4500.00 RUB\n  Assets:Bank:Main\n',
    );
    expect(parseTransactions(stored)).toHaveLength(5);

    const edits = payloadsOf(h, "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]?.chat_id).toBe(ALLOWED_USER);
    expect(edits[0]?.message_id).toBe(555);
    expect(edits[0]?.parse_mode).toBe("HTML");
    expect(edits[0]?.reply_markup).toEqual({ inline_keyboard: [] });
    const finalText = String(edits[0]?.text ?? "");
    expect(finalText).toContain("✅ <b>Подтверждено и записано в GitHub</b>");
    expect(finalText).toContain("Income:Scholarship    -4500.00 RUB");
    expect(finalText).toContain("📈 Всего расходов за декабрь 2026: <b>1 500,50 ₽</b>.");
    expect(finalText).toContain('<a href="https://github.com/student/ledger/commit/');
    // Итог редактирует исходное сообщение с кнопками, а не отправляет новое.
    expect(payloadsOf(h, "sendMessage")).toHaveLength(1);

    // --- Повторное нажатие: ни новых PUT, ни редактирования, ни дубля проводки ---
    await expectOk(await postWebhook(h, callbackUpdate(`confirm:${id}`, { messageId: 555 })));
    expect(h.llmRequests).toHaveLength(1);
    expect(h.githubOps).toHaveLength(8);
    expect(h.githubOps[7]).toMatchObject({ method: "GET", path: pendingPath });
    expect(payloadsOf(h, "editMessageText")).toHaveLength(1);
    expect(payloadsOf(h, "sendMessage")).toHaveLength(1);
    expect(payloadsOf(h, "answerCallbackQuery")).toHaveLength(2);
    expect(parsePending(h, id).status).toBe("confirmed");
    expect(parseTransactions(h.ledgerContent())).toHaveLength(5);
    expect(h.ledgerContent().split('"ИТМО" "Стипендия"').length - 1).toBe(1);
    expect(allLogs(h)).toContain('"event":"already_handled"');
    expectNoSecretsInLogs(h);
  });

  it("отмена заявки не меняет ledger; повторная отмена и подтверждение отменённой заявки игнорируются", async () => {
    h.queueExtraction(extraction(INCOME_EXTRACTION));
    await expectOk(await postWebhook(h, messageUpdate({ text: "Пришла стипендия 4500" })));
    const id = pendingIdFromPreview(h);
    const pendingPath = `.assistant/pending/${id}.json`;

    await expectOk(await postWebhook(h, callbackUpdate(`cancel:${id}`, { messageId: 555 })));

    expect(payloadsOf(h, "answerCallbackQuery")[0]).toMatchObject({ text: "Отменяю…" });
    expect(parsePending(h, id).status).toBe("cancelled");
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      `PUT ${pendingPath}`,
      `GET ${pendingPath}`,
      `PUT ${pendingPath}`,
    ]);
    expect(h.githubOps[3]?.message).toBe(`chore(pending): cancel ${id}`);

    const edits = payloadsOf(h, "editMessageText");
    expect(edits).toHaveLength(1);
    const cancelText = String(edits[0]?.text ?? "");
    expect(cancelText).toContain("❌ <b>Запись отменена.</b>");
    expect(cancelText).toContain("<code>ledger.beancount</code> не изменён.");
    expect(edits[0]?.reply_markup).toEqual({ inline_keyboard: [] });

    // Повторная отмена и попытка подтвердить уже отменённую заявку.
    await expectOk(await postWebhook(h, callbackUpdate(`cancel:${id}`, { messageId: 555 })));
    await expectOk(await postWebhook(h, callbackUpdate(`confirm:${id}`, { messageId: 555 })));

    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(parsePending(h, id).status).toBe("cancelled");
    expect(h.githubOps.filter((op) => op.method === "PUT")).toHaveLength(2);
    expect(h.githubOps.filter((op) => op.method === "GET")).toHaveLength(4);
    expect(payloadsOf(h, "editMessageText")).toHaveLength(1);
    expect(payloadsOf(h, "sendMessage")).toHaveLength(1);
    expect(h.llmRequests).toHaveLength(1);
    expect(allLogs(h)).toContain('"action":"cancel"');

    // Отменённую заявку нельзя подтвердить и после «processing»-захвата: статус не pending.
    const afterCancelAttempt = parsePending(h, id);
    expect(afterCancelAttempt.status).toBe("cancelled");
  });

  it("расход от 5000 ₽ требует подтверждения и показывает причину порога", async () => {
    h.queueExtraction(
      extraction({
        payee: "М.Видео",
        narration: "Ноутбук",
        type: "expense",
        amount: 7500,
        target_account: "Expenses:Shopping",
        confidence: 0.92,
      }),
    );
    await expectOk(await postWebhook(h, messageUpdate({ text: "Купил ноутбук за 7500" })));

    const previewText = lastText(h);
    expect(previewText).toContain("⚠️ <b>Нужно подтверждение перед записью</b>");
    expect(previewText).toContain("• Сумма 7500.00 RUB достигла порога подтверждения 5000.");
    expect(previewText).not.toContain("Это поступление (доход)");
    expect(previewText).toContain("Expenses:Shopping    7500.00 RUB");
    expect(previewText).toContain("<b>Тип:</b> расход · <b>Сумма:</b> 7 500,00 ₽");
    expect(payloadsOf(h, "sendMessage")[0]?.reply_markup).toBeDefined();
    expect(pendingIdFromPreview(h)).toMatch(/^[a-f0-9]{24}$/);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => op.method)).toEqual(["GET", "PUT"]);
    expect(h.githubOps[1]?.path.startsWith(".assistant/pending/")).toBe(true);
  });

  it("ветка уточнения имеет приоритет над подтверждением: доход с низкой уверенностью не создаёт заявку", async () => {
    h.queueExtraction(extraction({ ...INCOME_EXTRACTION, confidence: 0.6 }));
    await expectOk(await postWebhook(h, messageUpdate({ text: "Пришла стипендия 4500" })));

    const text = lastText(h);
    expect(text).toContain("🤔 <b>Нужно уточнить данные — файл не изменён</b>");
    expect(text).toContain("• Уверенность распознавания 60% ниже порога 75%.");
    expect(text).not.toContain("Нужно подтверждение");
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual(["GET ledger.beancount"]);
    expect([...h.files.keys()].filter((path) => path.startsWith(".assistant/"))).toEqual([]);
  });
});

describe("Ветка 2: уточнение данных", () => {
  it("«Купил тетрадки»: нет суммы и низкая уверенность → просит уточнить и ничего не пишет", async () => {
    h.queueExtraction(
      extraction({
        payee: "Неизвестно",
        narration: "Тетрадки",
        amount: 0,
        target_account: "Expenses:Education",
        missing_fields: ["amount"],
        confidence: 0.45,
      }),
    );
    await expectOk(await postWebhook(h, messageUpdate({ text: "Купил тетрадки" })));

    const text = lastText(h);
    expect(text).toContain("🤔 <b>Нужно уточнить данные — файл не изменён</b>");
    expect(text).toContain("• Не хватает данных: сумма операции.");
    expect(text).toContain("• Уверенность распознавания 45% ниже порога 75%.");
    expect(text).toContain("Уверенность распознавания: 45%.");
    expect(text).toContain("Файл <code>ledger.beancount</code> не изменён.");
    expect(text).toContain("Пришлите операцию заново одним сообщением");
    expect(text).toContain("«Кофе в ИТМО 220 ₽, наличные»");
    // Причина по amount не дублируется: поле уже названо в missing_fields.
    expect(text).not.toContain("Сумма операции должна быть больше нуля");

    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual(["GET ledger.beancount"]);
    expect([...h.files.keys()].filter((path) => path.startsWith(".assistant/"))).toEqual([]);
    expect(h.llmRequests).toHaveLength(1);
    expect(allLogs(h)).toContain('"branch":"clarify"');
    expectNoSecretsInLogs(h);
  });

  it("ошибки бизнес-валидации (нулевая сумма, неизвестный счёт) уводят в уточнение даже при высокой уверенности", async () => {
    h.queueExtraction(
      extraction({ narration: "Бесплатный кофе", amount: 0, missing_fields: [], confidence: 0.95 }),
    );
    await expectOk(await postWebhook(h, messageUpdate({ text: "Бесплатный кофе" })));
    let text = lastText(h);
    expect(text).toContain("🤔 <b>Нужно уточнить данные — файл не изменён</b>");
    expect(text).toContain("Сумма операции должна быть больше нуля — похоже, она не распознана.");
    expect(text).toContain("Уверенность распознавания: 95%.");

    h.queueExtraction(
      extraction({
        narration: "Покупка",
        amount: 300,
        target_account: "Expenses:Unknown",
        confidence: 0.98,
      }),
    );
    await expectOk(await postWebhook(h, messageUpdate({ text: "Покупка 300" })));
    text = lastText(h);
    expect(text).toContain("Счёт «Expenses:Unknown» отсутствует в списке открытых счетов ledger.beancount.");
    expect(text).toContain("Уверенность распознавания: 98%.");

    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      "GET ledger.beancount",
    ]);
    expect([...h.files.keys()].filter((path) => path.startsWith(".assistant/"))).toEqual([]);
    expect(h.llmRequests).toHaveLength(2);
  });
});

describe("Ветка 1 (отказ) и неподдерживаемые входы", () => {
  it("фото кота → is_financial_event=false: отказ без записи; без причины подставляется нейтральный текст", async () => {
    h.queueExtraction({
      is_financial_event: false,
      rejection_reason: "На изображении кот, а не чек, банковская операция или финансовый документ.",
      date: "2026-12-25",
      payee: "",
      narration: "",
      type: "expense",
      amount: 0,
      currency: "RUB",
      source_account: "",
      target_account: "",
      confidence: 0.99,
      missing_fields: [],
    });
    await expectOk(await postWebhook(h, photoMessage()));

    expect(h.fileDownloads).toEqual([PHOTO_FILE_PATH]);
    expect(Array.isArray(llmMessageContent(h))).toBe(true);
    const text = lastText(h);
    expect(text).toContain("🚫 <b>Не могу записать это как финансовую операцию</b>");
    expect(text).toContain("Причина: На изображении кот, а не чек, банковская операция или финансовый документ.");
    expect(text).toContain("Файл <code>ledger.beancount</code> не изменён.");
    expect(text).not.toContain("Нужно уточнить");

    // Текст без финансовой операции и без rejection_reason.
    h.queueExtraction({ is_financial_event: false, rejection_reason: null });
    await expectOk(await postWebhook(h, messageUpdate({ text: "Привет, как дела?" })));
    expect(lastText(h)).toContain("Причина: Сообщение не похоже на финансовую операцию.");

    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      "GET ledger.beancount",
    ]);
    expect([...h.files.keys()].filter((path) => path.startsWith(".assistant/"))).toEqual([]);
    expect(allLogs(h)).toContain('"branch":"reject"');
    expectNoSecretsInLogs(h);
  });

  it("стикер, пустой текст, документ, голосовое и геолокация отклоняются детерминированно, без LLM и GitHub", async () => {
    const cases: Array<[Json, string]> = [
      [messageUpdate({ sticker: { file_id: "sticker-1", emoji: "🐱" } }), "Стикеры не поддерживаются"],
      [messageUpdate({ text: "   " }), "Пустое сообщение"],
      [
        messageUpdate({ document: { file_name: "receipt.png", mime_type: "image/png", file_size: 1000 } }),
        "Изображение пришло файлом",
      ],
      [
        messageUpdate({ document: { file_name: "statement.pdf", mime_type: "application/pdf", file_size: 1000 } }),
        "Документы и файлы не поддерживаются",
      ],
      [messageUpdate({ voice: { file_id: "voice-1", duration: 3 } }), "Аудио, видео и анимации не поддерживаются"],
      [
        messageUpdate({ location: { latitude: 59.9, longitude: 30.3 } }),
        "Геолокации, контакты, опросы и истории не поддерживаются",
      ],
    ];

    for (const [update, expected] of cases) {
      await expectOk(await postWebhook(h, update));
      expect(lastText(h)).toContain(expected);
      if (expected !== "Пустое сообщение") {
        expect(lastText(h)).toContain("ledger.beancount не изменён");
      }
    }

    expect(h.llmRequests).toHaveLength(0);
    expect(h.githubOps).toHaveLength(0);
    expect(h.fileDownloads).toHaveLength(0);
    expect(h.telegramCalls).toHaveLength(cases.length);
    expect(h.telegramCalls.every((call) => call.method === "sendMessage")).toBe(true);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(allLogs(h)).toContain('"llmCalled":false');
  });
});

describe("Ошибки LLM и GitHub", () => {
  it("ошибки LLM (401, 429, невалидный ответ): понятные сообщения, ledger не тронут, секреты не утекают", async () => {
    h.queueLlmHttpError(401, JSON.stringify({ error: { message: "No auth credentials found" } }));
    await expectOk(await postWebhook(h, messageUpdate({ text: "Кофе в ИТМО 220р" })));
    let text = lastText(h);
    expect(text).toContain("⚠️ LLM API временно недоступен (HTTP 401).");
    expect(text).toContain("Файл <code>ledger.beancount</code> не изменён. Попробуйте отправить сообщение ещё раз.");
    expect(h.llmRequests).toHaveLength(1);

    h.queueLlmHttpError(429, '{"error":{"message":"rate limited"}}');
    await expectOk(await postWebhook(h, messageUpdate({ text: "Кофе 250р" })));
    text = lastText(h);
    expect(text).toContain("⏳ Бесплатная модель сейчас перегружена (HTTP 429).");
    expect(text).toContain("Файл <code>ledger.beancount</code> не изменён.");

    h.queueLlmContent("Извините, я не могу вернуть JSON");
    await expectOk(await postWebhook(h, messageUpdate({ text: "Кофе 300р" })));
    text = lastText(h);
    expect(text).toContain("⚠️ ИИ вернул ответ не по схеме и не смог его исправить.");
    expect(text).toContain("Файл <code>ledger.beancount</code> не изменён.");

    expect(h.llmRequests).toHaveLength(3);
    expect(h.llmQueue).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      "GET ledger.beancount",
      "GET ledger.beancount",
    ]);
    expect(allLogs(h)).toContain("extraction_failed");
    expect(allLogs(h)).toContain("attempt_failed");
    expectNoSecretsInLogs(h);
  });

  it("ошибка авторизации GitHub при чтении ledger и отсутствие конфигурации GitHub: LLM не вызывается", async () => {
    h.queueExtraction(extraction());
    await expectOk(await postWebhook(h, messageUpdate({ text: "Кофе 220" }), { GITHUB_TOKEN: "wrong-token" }));

    const text = lastText(h);
    expect(text).toContain(
      "⚠️ GitHub отклонил доступ. Проверьте <code>GITHUB_TOKEN</code> и права <i>Contents: Read and write</i> у репозитория. Запись не выполнена.",
    );
    expect(h.llmRequests).toHaveLength(0);
    expect(h.llmQueue).toHaveLength(1);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps).toHaveLength(0);
    expect(allLogs(h)).toContain("ledger_load_failed");
    expect(allLogs(h)).not.toContain("wrong-token");

    // Конфигурация GitHub неполная: сообщение об ошибке настроек, ни одного внешнего вызова.
    h.llmQueue.length = 0;
    const telegramCallsBefore = h.telegramCalls.length;
    const fetchCallsBefore = h.fetchImpl.mock.calls.length;
    await expectOk(await postWebhook(h, messageUpdate({ text: "Кофе 220" }), { GITHUB_REPO: "" }));

    expect(lastText(h)).toContain("⚙️ GitHub не настроен: проверьте переменные окружения Worker");
    expect(lastText(h)).toContain("Запись не выполнена.");
    // Добавился только текст ошибки; sendChatAction и обращения к GitHub/LLM не было.
    expect(h.telegramCalls.length).toBe(telegramCallsBefore + 1);
    expect(h.fetchImpl.mock.calls.length).toBe(fetchCallsBefore + 1);
    expect(payloadsOf(h, "sendChatAction")).toHaveLength(1); // остался только от первой попытки
    expect(h.llmRequests).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(allLogs(h)).toContain("github_config_error");
  });
});

describe("Callback-кнопки: защита и краевые случаи", () => {
  it("чужой пользователь, неизвестное действие, некорректный id и несуществующая заявка обрабатываются безопасно", async () => {
    // Чужой пользователь.
    await expectOk(
      await postWebhook(h, callbackUpdate("confirm:aaaaaaaaaaaaaaaaaaaaaaaa", { from: { id: 777 }, chatId: 777 })),
    );
    expect(payloadsOf(h, "answerCallbackQuery")[0]).toMatchObject({ text: "Нет доступа." });
    expect(payloadsOf(h, "editMessageText")).toHaveLength(0);
    expect(payloadsOf(h, "sendMessage")).toHaveLength(0);

    // Неизвестное действие и некорректный id.
    await expectOk(await postWebhook(h, callbackUpdate("hello")));
    expect(payloadsOf(h, "answerCallbackQuery")[1]).toMatchObject({ text: "Неизвестное действие." });
    await expectOk(await postWebhook(h, callbackUpdate("confirm:not-an-id")));
    expect(payloadsOf(h, "answerCallbackQuery")[2]).toMatchObject({ text: "Неизвестное действие." });
    expect(payloadsOf(h, "editMessageText")).toHaveLength(0);

    const githubFetchesBefore = h.fetchImpl.mock.calls.filter(([url]) =>
      String(url).startsWith("https://api.github.com"),
    ).length;
    expect(githubFetchesBefore).toBe(0);
    expect(h.llmRequests).toHaveLength(0);

    // Валидный по формату, но несуществующий id: заявка не найдена, ledger не тронут.
    await expectOk(await postWebhook(h, callbackUpdate("confirm:aaaaaaaaaaaaaaaaaaaaaaaa", { messageId: 555 })));
    expect(payloadsOf(h, "answerCallbackQuery")[3]).toMatchObject({ text: "Принято, записываю…" });
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET .assistant/pending/aaaaaaaaaaaaaaaaaaaaaaaa.json",
    ]);
    const edits = payloadsOf(h, "editMessageText");
    expect(edits).toHaveLength(1);
    expect(edits[0]?.chat_id).toBe(ALLOWED_USER);
    expect(edits[0]?.message_id).toBe(555);
    expect(edits[0]?.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(edits[0]?.text ?? "")).toContain(
      "⌛ Заявка не найдена. Отправьте операцию заново — файл не изменён.",
    );
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.llmRequests).toHaveLength(0);
  });

  it("просроченная заявка помечается expired и не пишет в ledger", async () => {
    const id = "cccccccccccccccccccccccc";
    const record = createPendingRecord({
      id,
      transaction: {
        date: "2026-12-25",
        payee: "ИТМО",
        narration: "Стипендия",
        type: "income",
        amount: 4500,
        currency: "RUB",
        source_account: "Assets:Bank:Main",
        target_account: "Income:Scholarship",
      },
      telegramChatId: ALLOWED_USER,
      ttlMinutes: 60,
      now: new Date("2026-12-20T09:00:00.000Z"),
    });
    const pendingPath = `.assistant/pending/${id}.json`;
    h.setFile(pendingPath, `${JSON.stringify(record, null, 2)}\n`);
    const shaBefore = h.files.get(pendingPath)?.sha;

    await expectOk(await postWebhook(h, callbackUpdate(`confirm:${id}`, { messageId: 555 })));

    expect(parsePending(h, id).status).toBe("expired");
    expect(h.files.get(pendingPath)?.sha).not.toBe(shaBefore);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      `GET ${pendingPath}`,
      `PUT ${pendingPath}`,
    ]);
    expect(h.githubOps[1]?.message).toBe(`chore(pending): expire ${id}`);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);

    const edits = payloadsOf(h, "editMessageText");
    expect(edits).toHaveLength(1);
    expect(String(edits[0]?.text ?? "")).toContain("⌛ Срок подтверждения истёк. Отправьте операцию заново.");
    expect(edits[0]?.reply_markup).toEqual({ inline_keyboard: [] });

    // Повторное нажатие по просроченной заявке ничего не меняет.
    await expectOk(await postWebhook(h, callbackUpdate(`cancel:${id}`, { messageId: 555 })));
    expect(payloadsOf(h, "editMessageText")).toHaveLength(1);
    expect(h.githubOps.filter((op) => op.method === "PUT")).toHaveLength(1);
  });

  it("гонка подтверждений: если заявку уже захватил другой обработчик, конфликт claim не пишет дубль и не перезаписывает сообщение", async () => {
    h.queueExtraction(extraction(INCOME_EXTRACTION));
    await expectOk(await postWebhook(h, messageUpdate({ text: "Пришла стипендия 4500" })));
    const id = pendingIdFromPreview(h);
    const pendingPath = `.assistant/pending/${id}.json`;

    h.githubBeforePut = (path) => {
      if (path !== pendingPath) return null;
      const current = parseJsonFile(h, pendingPath);
      const file = h.files.get(pendingPath);
      expect(file).toBeDefined();
      const locked = { ...current, status: "processing", updatedAt: "2026-12-25T09:00:01.000Z" };
      h.setFile(pendingPath, `${JSON.stringify(locked, null, 2)}\n`);
      return jsonResponse({ message: `${path} does not match ${String(file?.sha)}` }, 409);
    };

    await expectOk(await postWebhook(h, callbackUpdate(`confirm:${id}`, { messageId: 555 })));
    h.githubBeforePut = null;

    expect(parsePending(h, id).status).toBe("processing");
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET ledger.beancount",
      `PUT ${pendingPath}`,
      `GET ${pendingPath}`,
      `PUT ${pendingPath}`,
    ]);
    expect(payloadsOf(h, "editMessageText")).toHaveLength(0);
    expect(payloadsOf(h, "sendMessage")).toHaveLength(1);
    expect(payloadsOf(h, "answerCallbackQuery")).toHaveLength(1);
    expect(allLogs(h)).toContain("claim_conflict");

    // Пока заявка в processing, второе нажатие тоже безопасно игнорируется.
    await expectOk(await postWebhook(h, callbackUpdate(`confirm:${id}`, { messageId: 555 })));
    expect(h.githubOps).toHaveLength(5);
    expect(h.githubOps[4]).toMatchObject({ method: "GET", path: pendingPath });
    expect(payloadsOf(h, "editMessageText")).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(allLogs(h)).toContain('"event":"already_handled"');
  });

  it("если Telegram не дал отредактировать сообщение, итог отправляется новым сообщением", async () => {
    h.queueExtraction(extraction(INCOME_EXTRACTION));
    await expectOk(await postWebhook(h, messageUpdate({ text: "Пришла стипендия 4500" })));
    const id = pendingIdFromPreview(h);

    h.failTelegram("editMessageText", 1);
    await expectOk(await postWebhook(h, callbackUpdate(`cancel:${id}`, { messageId: 555 })));

    expect(payloadsOf(h, "editMessageText")).toHaveLength(1);
    const sent = payloadsOf(h, "sendMessage");
    expect(sent).toHaveLength(2);
    expect(String(sent[1]?.text ?? "")).toContain("Запись отменена");
    expect(String(sent[1]?.text ?? "")).toContain("<code>ledger.beancount</code> не изменён.");
    expect(parsePending(h, id).status).toBe("cancelled");
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(allLogs(h)).toContain("edit_message_failed");
  });
});

describe("Этап 6: исправление и удаление операций прямо в боте", () => {
  function blockAt(index: number) {
    const block = parseTransactionBlocks(SAMPLE_LEDGER)[index];
    if (!block) throw new Error(`В SAMPLE_LEDGER нет блока №${index}`);
    return block;
  }

  function expectedEditMenu(id: string): string[] {
    return [
      `eda:${id}`,
      `edc:${id}`,
      `edd:${id}`,
      `edp:${id}`,
      `edn:${id}`,
      `del:${id}`,
      "last",
      `edx:${id}`,
    ];
  }

  function ledgerPuts() {
    return h.githubOps.filter((op) => op.method === "PUT" && op.path === "ledger.beancount");
  }

  it("/last добавляет кнопки «Изменить»/«Удалить» с id блоков и «Обновить»", async () => {
    const newestFirst = [...parseTransactionBlocks(SAMPLE_LEDGER)].reverse();
    await expectOk(await postWebhook(h, messageUpdate({ text: "/last" })));

    const payload = lastPayload(h, "sendMessage");
    expect(payload.reply_markup).toEqual({
      inline_keyboard: [
        ...newestFirst.map((block, index) => [
          { text: `✏️ Изменить №${index + 1}`, callback_data: `edit:${block.id}` },
          { text: `🗑 Удалить №${index + 1}`, callback_data: `del:${block.id}` },
        ]),
        [{ text: "🔄 Обновить", callback_data: "last" }],
      ],
    });

    const text = String(payload.text);
    expect(text).toContain("📒 <b>Последние записи в ledger.beancount</b>");
    for (const index of newestFirst.keys()) {
      expect(text).toContain(`<b>${index + 1}.</b>\n<pre>`);
    }
    expect(text.indexOf("Кофе в кампусе")).toBeLessThan(text.indexOf("Продукты на неделю"));
    expect(text.indexOf("Продукты на неделю")).toBeLessThan(text.indexOf("Стипендия за ноябрь"));
    expect(text.indexOf("Стипендия за ноябрь")).toBeLessThan(text.indexOf("Начальный остаток"));
    expect(h.llmRequests).toHaveLength(0);
  });

  it("/last N: диапазон 1…20 с зажимом границ, заголовок по числу записей, по умолчанию 5", async () => {
    const cases: Array<{ cmd: string; title: string; count: number }> = [
      { cmd: "/last 1", title: "Последняя запись", count: 1 },
      { cmd: "/last 2", title: "Последние 2 записи", count: 2 },
      { cmd: "/last 3", title: "Последние 3 записи", count: 3 },
      { cmd: "/last 0", title: "Последняя запись", count: 1 },
      { cmd: "/last 50", title: "Последние записи", count: 4 },
      { cmd: "/last abc", title: "Последние записи", count: 4 },
      { cmd: "/last -3", title: "Последние записи", count: 4 },
    ];

    for (const item of cases) {
      await expectOk(await postWebhook(h, messageUpdate({ text: item.cmd })));
      const payload = lastPayload(h, "sendMessage");
      const text = String(payload.text);
      expect(text, item.cmd).toContain(`📒 <b>${item.title} в ledger.beancount</b>`);
      expect(text.split("<pre>").length - 1, item.cmd).toBe(item.count);
      expect(buttonsOf(payload), item.cmd).toHaveLength(item.count * 2 + 1);
      expect(buttonsOf(payload).at(-1), item.cmd).toBe("last");
      expect(text, item.cmd).not.toContain("50 записей");
    }
  });

  it("правка суммы: меню → подсказка с маркером → Reply → PUT с sha, коммит fix(ledger): edit amount, без LLM", async () => {
    const target = blockAt(3); // ИТМО, Кофе в кампусе, 220.00 RUB
    const promptId = 700;

    await expectOk(await postWebhook(h, callbackUpdate(`edit:${target.id}`, { messageId: promptId })));
    expect(answerTexts(h)).toEqual(["Открываю операцию…"]);
    let edit = lastPayload(h, "editMessageText");
    expect(edit.chat_id).toBe(ALLOWED_USER);
    expect(edit.message_id).toBe(promptId);
    expect(String(edit.text)).toContain("✏️ <b>Исправление операции</b>");
    expect(String(edit.text)).toContain("Expenses:Cafe    220.00 RUB");
    expect(buttonsOf(edit)).toEqual(expectedEditMenu(target.id));
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual(["GET ledger.beancount"]);

    await expectOk(await postWebhook(h, callbackUpdate(`eda:${target.id}`, { messageId: promptId })));
    expect(answerTexts(h).at(-1)).toBe("Жду новое значение…");
    edit = lastPayload(h, "editMessageText");
    const promptText = String(edit.text);
    expect(promptText).toContain("✏️ <b>Изменение: Сумма</b>");
    expect(promptText).toContain("Ответьте (Reply)");
    expect(promptText).toContain(`#edit-${target.id}-amount`);
    expect(buttonsOf(edit)).toEqual([`edx:${target.id}`]);

    // Невалидный ввод: понятная ошибка, ни PUT, ни LLM.
    await expectOk(await postWebhook(h, replyUpdate(promptText, promptId, "abc")));
    expect(lastText(h)).toContain("⚠️ <b>Не понял сумму.</b>");
    expect(lastText(h)).toContain("<code>ledger.beancount</code> не изменён");
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.llmRequests).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);

    // Валидный ввод: Reply на сообщение с подсказкой.
    await expectOk(await postWebhook(h, replyUpdate(promptText, promptId, "1 250,50 ₽")));
    const puts = ledgerPuts();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      message: "fix(ledger): edit amount — 2026-12-05 ИТМО",
      sha: "sha-1",
    });

    edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(promptId);
    const successText = String(edit.text);
    expect(successText).toContain("✅ <b>Операция исправлена</b>");
    expect(successText).toContain("Expenses:Cafe    1250.50 RUB");
    expect(successText).toContain("<b>Изменено:</b> Сумма: 1 250,50 ₽");
    expect(successText).toContain("Коммит: <a href=\"https://github.com/student/ledger/commit/commit-");
    expect(successText).not.toContain("220.00 RUB");

    const newBlock = parseTransactionBlocks(h.ledgerContent()).find(
      (block) => block.transaction.payee === "ИТМО" && block.transaction.narration === "Кофе в кампусе",
    );
    expect(newBlock).toBeDefined();
    expect(newBlock?.id).not.toBe(target.id);
    expect(newBlock?.transaction.postings).toEqual([
      { account: "Expenses:Cafe", amount: 1250.5, currency: "RUB" },
      { account: "Assets:Cash", amount: null, currency: null },
    ]);
    expect(buttonsOf(edit)).toEqual([`edit:${newBlock?.id}`, "last"]);
    expect(h.llmRequests).toHaveLength(0);

    // Старый id после правки не находится: карточка «Операция не найдена» без PUT.
    await expectOk(await postWebhook(h, callbackUpdate(`edit:${target.id}`, { messageId: promptId })));
    edit = lastPayload(h, "editMessageText");
    expect(String(edit.text)).toContain("⚠️ <b>Операция не найдена</b>");
    expect(buttonsOf(edit)).toEqual(["last"]);
    expect(ledgerPuts()).toHaveLength(1);
    expect(h.llmRequests).toHaveLength(0);

    // Новый id из кнопки «Изменить ещё» открывает актуальную операцию.
    await expectOk(await postWebhook(h, callbackUpdate(`edit:${newBlock?.id}`, { messageId: promptId })));
    edit = lastPayload(h, "editMessageText");
    expect(String(edit.text)).toContain("✏️ <b>Исправление операции</b>");
    expect(String(edit.text)).toContain("Expenses:Cafe    1250.50 RUB");
    expect(buttonsOf(edit)).toEqual(expectedEditMenu(newBlock?.id ?? ""));
    expectNoSecretsInLogs(h);
  });

  it("смена категории: пикер открытых счетов того же раздела, недопустимые счета отклоняются, успех коммитит edit category", async () => {
    const target = blockAt(2); // ВкусВилл, Expenses:Groceries 1280.50 RUB
    const messageId = 701;

    await expectOk(await postWebhook(h, callbackUpdate(`edc:${target.id}`, { messageId })));
    expect(answerTexts(h)).toEqual(["Показываю категории…"]);
    let edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(messageId);
    expect(String(edit.text)).toContain("🗂 <b>Выбор категории</b>");
    expect(String(edit.text)).toContain("Сейчас: <b>Продукты</b> (<code>Expenses:Groceries</code>)");
    const pickerData = buttonsOf(edit);
    expect(pickerData).toContain(`edcs:${target.id}:Expenses:Cafe`);
    expect(pickerData).toContain(`edcs:${target.id}:Expenses:Transport`);
    expect(pickerData).not.toContain(`edcs:${target.id}:Expenses:Groceries`);
    expect(pickerData.filter((data) => data.startsWith(`edcs:${target.id}:`))).toHaveLength(8);
    for (const data of pickerData.filter((item) => item.startsWith(`edcs:${target.id}:`))) {
      expect(data.startsWith(`edcs:${target.id}:Expenses:`)).toBe(true);
    }
    expect(pickerData).toContain(`edit:${target.id}`);
    expect(pickerData).toContain("last");

    // Счёт не из директив open.
    await expectOk(await postWebhook(h, callbackUpdate(`edcs:${target.id}:Expenses:Unknown`, { messageId })));
    edit = lastPayload(h, "editMessageText");
    expect(String(edit.text)).toContain("⚠️ <b>Не удалось изменить операцию</b>");
    expect(String(edit.text)).toContain("Счёт Expenses:Unknown не объявлен директивой open в ledger.beancount.");
    expect(buttonsOf(edit)).toEqual(expectedEditMenu(target.id));

    // Счёт из другого раздела.
    await expectOk(await postWebhook(h, callbackUpdate(`edcs:${target.id}:Income:Scholarship`, { messageId })));
    edit = lastPayload(h, "editMessageText");
    expect(String(edit.text)).toContain("Счёт должен быть из раздела Expenses:…");
    expect(buttonsOf(edit)).toEqual(expectedEditMenu(target.id));
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);

    // Допустимый открытый счёт того же раздела.
    await expectOk(await postWebhook(h, callbackUpdate(`edcs:${target.id}:Expenses:Cafe`, { messageId })));
    expect(answerTexts(h).at(-1)).toBe("Сохраняю…");
    const puts = ledgerPuts();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      message: "fix(ledger): edit category — 2026-12-03 ВкусВилл",
      sha: "sha-1",
    });

    edit = lastPayload(h, "editMessageText");
    const successText = String(edit.text);
    expect(successText).toContain("✅ <b>Операция исправлена</b>");
    expect(successText).toContain("Expenses:Cafe    1280.50 RUB");
    expect(successText).toContain("<b>Изменено:</b> Категория: Кафе и перекусы (Expenses:Cafe)");
    expect(successText).not.toContain("Expenses:Groceries");

    const changed = parseTransactionBlocks(h.ledgerContent()).find(
      (block) => block.transaction.narration === "Продукты на неделю",
    );
    expect(changed).toBeDefined();
    expect(changed?.id).not.toBe(target.id);
    expect(changed?.transaction.postings).toEqual([
      { account: "Expenses:Cafe", amount: 1280.5, currency: "RUB" },
      { account: "Assets:Bank:Main", amount: null, currency: null },
    ]);
    expect(parseTransactions(h.ledgerContent())).toHaveLength(4);
    expect(buttonsOf(edit)).toEqual([`edit:${changed?.id}`, "last"]);
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("конфликт 409 при смене категории: Worker перечитывает ledger и применяет правку поверх чужой записи", async () => {
    const target = blockAt(2);
    const concurrent = '2026-12-25 * "Кафе" "Обед"\n  Expenses:Cafe    450.00 RUB\n  Assets:Bank:Main\n';
    let injected = false;
    h.githubBeforePut = (path) => {
      if (path !== "ledger.beancount" || injected) return null;
      injected = true;
      h.seedLedger(`${h.ledgerContent()}\n${concurrent}`);
      return jsonResponse({ message: "ledger.beancount does not match sha" }, 409);
    };

    await expectOk(await postWebhook(h, callbackUpdate(`edcs:${target.id}:Expenses:Cafe`, { messageId: 760 })));

    const puts = ledgerPuts();
    expect(puts).toHaveLength(2);
    expect(puts[0]?.sha).toBe("sha-1");
    expect(puts[1]?.sha).toBe("sha-2");
    expect(puts[1]?.message).toBe("fix(ledger): edit category — 2026-12-03 ВкусВилл");

    const blocks = parseTransactionBlocks(h.ledgerContent());
    expect(blocks).toHaveLength(5);
    expect(blocks.find((block) => block.transaction.narration === "Обед")?.transaction.postings[0]).toEqual({
      account: "Expenses:Cafe",
      amount: 450,
      currency: "RUB",
    });
    expect(blocks.find((block) => block.transaction.narration === "Продукты на неделю")?.transaction.postings[0]).toEqual({
      account: "Expenses:Cafe",
      amount: 1280.5,
      currency: "RUB",
    });

    const edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(760);
    expect(String(edit.text)).toContain("✅ <b>Операция исправлена</b>");
    expect(String(edit.text)).toContain("Категория: Кафе и перекусы (Expenses:Cafe)");
    expect(allLogs(h)).toContain("ledger_conflict_retry");
    expect(String(allLogs(h))).toContain('"attempts":2');
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("удаление: подтверждение → dely → PUT, коммит fix(ledger): delete; повтор и отмена безопасны", async () => {
    const target = blockAt(2); // ВкусВилл, Продукты на неделю
    const confirmId = 702;

    await expectOk(await postWebhook(h, callbackUpdate(`del:${target.id}`, { messageId: confirmId })));
    expect(answerTexts(h)).toEqual(["Проверяю операцию…"]);
    let edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(confirmId);
    expect(String(edit.text)).toContain("🗑 <b>Удалить операцию?</b>");
    expect(String(edit.text)).toContain("Expenses:Groceries    1280.50 RUB");
    expect(String(edit.text)).toContain("История коммитов сохранится в GitHub");
    expect(buttonsOf(edit)).toEqual([`dely:${target.id}`, `edit:${target.id}`, "last"]);
    expect(h.githubOps.map((op) => `${op.method} ${op.path}`)).toEqual(["GET ledger.beancount"]);
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);

    await expectOk(await postWebhook(h, callbackUpdate(`dely:${target.id}`, { messageId: confirmId })));
    expect(answerTexts(h).at(-1)).toBe("Удаляю…");
    const puts = ledgerPuts();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      message: "fix(ledger): delete 2026-12-03 — ВкусВилл",
      sha: "sha-1",
    });

    edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(confirmId);
    const successText = String(edit.text);
    expect(successText).toContain("🗑 <b>Операция удалена из ledger.beancount</b>");
    expect(successText).toContain("2026-12-03 * &quot;ВкусВилл&quot; &quot;Продукты на неделю&quot;");
    expect(successText).toContain("Коммит: <a href=\"https://github.com/student/ledger/commit/commit-");
    expect(buttonsOf(edit)).toEqual(["last"]);
    expect(h.ledgerContent()).not.toContain("Продукты на неделю");
    expect(h.ledgerContent()).toContain("open Expenses:Groceries RUB"); // справочник счетов сохранён
    expect(h.ledgerContent()).toContain('option "operating_currency" "RUB"');
    expect(parseTransactions(h.ledgerContent())).toHaveLength(3);

    // Повторное нажатие «Да, удалить» по тому же id: not_found без нового PUT.
    const ledgerAfterDelete = h.ledgerContent();
    await expectOk(await postWebhook(h, callbackUpdate(`dely:${target.id}`, { messageId: confirmId })));
    expect(answerTexts(h).at(-1)).toBe("Удаляю…");
    edit = lastPayload(h, "editMessageText");
    expect(String(edit.text)).toContain("⚠️ <b>Операция не найдена</b>");
    expect(buttonsOf(edit)).toEqual(["last"]);
    expect(ledgerPuts()).toHaveLength(1);
    expect(h.ledgerContent()).toBe(ledgerAfterDelete);

    // Отмена (edx) не обращается к GitHub и не меняет ledger.
    const githubOpsBeforeCancel = h.githubOps.length;
    await expectOk(await postWebhook(h, callbackUpdate(`edx:${target.id}`, { messageId: 703 })));
    expect(answerTexts(h).at(-1)).toBe("Закрываю…");
    edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(703);
    expect(String(edit.text)).toContain("✖️ <b>Действие отменено.</b>");
    expect(String(edit.text)).toContain("<code>ledger.beancount</code> не изменён");
    expect(buttonsOf(edit)).toEqual(["last"]);
    expect(h.githubOps).toHaveLength(githubOpsBeforeCancel);
    expect(h.ledgerContent()).toBe(ledgerAfterDelete);

    expect(answerTexts(h)).toEqual(["Проверяю операцию…", "Удаляю…", "Удаляю…", "Закрываю…"]);
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("кнопка «Обновить» (callback last) перечитывает ledger и показывает актуальный список", async () => {
    const newest = blockAt(3); // Кофе в кампусе — самая новая запись
    await expectOk(await postWebhook(h, callbackUpdate(`dely:${newest.id}`, { messageId: 704 })));
    const ledgerAfterDelete = h.ledgerContent();

    await expectOk(await postWebhook(h, callbackUpdate("last", { messageId: 704 })));
    const edit = lastPayload(h, "editMessageText");
    const text = String(edit.text);
    expect(edit.message_id).toBe(704);
    expect(text).toContain("📒 <b>Последние записи в ledger.beancount</b>");
    expect(text.split("<pre>").length - 1).toBe(3);
    expect(text).not.toContain("Кофе в кампусе");
    expect(buttonsOf(edit)).toHaveLength(3 * 2 + 1);
    expect(buttonsOf(edit).at(-1)).toBe("last");
    expect(answerTexts(h)).toEqual(["Удаляю…", "Обновляю…"]);
    expect(h.ledgerContent()).toBe(ledgerAfterDelete);
    expect(h.llmRequests).toHaveLength(0);
  });

  it("правка даты через Reply: форматы ГГГГ-ММ-ДД и ДД.ММ.ГГГГ, будущая дата отклоняется", async () => {
    const target = blockAt(3); // 2026-12-05
    const promptId = 710;

    await expectOk(await postWebhook(h, callbackUpdate(`edd:${target.id}`, { messageId: promptId })));
    let edit = lastPayload(h, "editMessageText");
    const promptText = String(edit.text);
    expect(promptText).toContain("✏️ <b>Изменение: Дата</b>");
    expect(promptText).toContain("ГГГГ-ММ-ДД");
    expect(promptText).toContain("Не позже сегодняшней даты, например: <b>2026-12-25</b>");
    expect(promptText).toContain(`#edit-${target.id}-date`);
    expect(buttonsOf(edit)).toEqual([`edx:${target.id}`]);

    // Несуществующая дата.
    await expectOk(await postWebhook(h, replyUpdate(promptText, promptId, "2026-02-30")));
    expect(lastText(h)).toContain("⚠️ <b>Не понял дату.</b>");
    expect(ledgerPuts()).toHaveLength(0);

    // Будущая дата.
    await expectOk(await postWebhook(h, replyUpdate(promptText, promptId, "2027-01-01")));
    expect(lastText(h)).toContain("⚠️ <b>Не удалось изменить операцию</b>");
    expect(lastText(h)).toContain("Дата операции не может быть позже сегодняшней (2026-12-25)");
    expect(lastText(h)).toContain("<code>ledger.beancount</code> не изменён");
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);

    // Допустимая дата в формате ДД.ММ.ГГГГ.
    await expectOk(await postWebhook(h, replyUpdate(promptText, promptId, "20.12.2026")));
    const puts = ledgerPuts();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      message: "fix(ledger): edit date — 2026-12-20 ИТМО",
      sha: "sha-1",
    });

    edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(promptId);
    const successText = String(edit.text);
    expect(successText).toContain("✅ <b>Операция исправлена</b>");
    expect(successText).toContain("2026-12-20 * &quot;ИТМО&quot; &quot;Кофе в кампусе&quot;");
    expect(successText).not.toContain("2026-12-05");
    expect(successText).toContain("<b>Изменено:</b> Дата: 2026-12-20");

    const changed = parseTransactionBlocks(h.ledgerContent()).find(
      (block) => block.transaction.narration === "Кофе в кампусе",
    );
    expect(changed?.transaction.date).toBe("2026-12-20");
    expect(changed?.transaction.postings).toEqual([
      { account: "Expenses:Cafe", amount: 220, currency: "RUB" },
      { account: "Assets:Cash", amount: null, currency: null },
    ]);
    expect(buttonsOf(edit)).toEqual([`edit:${changed?.id}`, "last"]);
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("правка получателя и описания через Reply: экранирование кавычек, пустой ввод и неизменное значение отклоняются", async () => {
    const target = blockAt(2); // ВкусВилл / Продукты на неделю
    const payeePromptId = 720;

    await expectOk(await postWebhook(h, callbackUpdate(`edp:${target.id}`, { messageId: payeePromptId })));
    let edit = lastPayload(h, "editMessageText");
    const payeePrompt = String(edit.text);
    expect(payeePrompt).toContain("✏️ <b>Изменение: Получатель</b>");
    expect(payeePrompt).toContain(`#edit-${target.id}-payee`);
    expect(buttonsOf(edit)).toEqual([`edx:${target.id}`]);

    await expectOk(await postWebhook(h, replyUpdate(payeePrompt, payeePromptId, "   ")));
    expect(lastText(h)).toContain("⚠️ <b>Получатель не может быть пустым.</b>");
    expect(ledgerPuts()).toHaveLength(0);

    await expectOk(await postWebhook(h, replyUpdate(payeePrompt, payeePromptId, "ВкусВилл")));
    expect(lastText(h)).toContain("⚠️ <b>Не удалось изменить операцию</b>");
    expect(lastText(h)).toContain("Получатель не изменился.");
    expect(ledgerPuts()).toHaveLength(0);

    await expectOk(await postWebhook(h, replyUpdate(payeePrompt, payeePromptId, 'ВкусВилл "Экспресс"')));
    let puts = ledgerPuts();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      message: 'fix(ledger): edit payee — 2026-12-03 ВкусВилл "Экспресс"',
      sha: "sha-1",
    });

    edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(payeePromptId);
    expect(String(edit.text)).toContain("✅ <b>Операция исправлена</b>");
    expect(String(edit.text)).toContain("ВкусВилл \\&quot;Экспресс\\&quot;");
    expect(String(edit.text)).toContain("<b>Изменено:</b> Получатель");
    expect(h.ledgerContent()).toContain('2026-12-03 * "ВкусВилл \\"Экспресс\\"" "Продукты на неделю"');
    expect(parseTransactions(h.ledgerContent()).find((tx) => tx.narration === "Продукты на неделю")?.payee).toBe(
      'ВкусВилл "Экспресс"',
    );

    const afterPayee = parseTransactionBlocks(h.ledgerContent()).find(
      (block) => block.transaction.narration === "Продукты на неделю",
    );
    expect(afterPayee).toBeDefined();
    const narrationPromptId = 721;

    await expectOk(await postWebhook(h, callbackUpdate(`edn:${afterPayee?.id}`, { messageId: narrationPromptId })));
    edit = lastPayload(h, "editMessageText");
    const narrationPrompt = String(edit.text);
    expect(narrationPrompt).toContain("✏️ <b>Изменение: Описание</b>");
    expect(narrationPrompt).toContain(`#edit-${afterPayee?.id}-narration`);
    expect(buttonsOf(edit)).toEqual([`edx:${afterPayee?.id}`]);

    await expectOk(await postWebhook(h, replyUpdate(narrationPrompt, narrationPromptId, "   ")));
    expect(lastText(h)).toContain("⚠️ <b>Описание не может быть пустым.</b>");
    expect(ledgerPuts()).toHaveLength(1);

    await expectOk(
      await postWebhook(h, replyUpdate(narrationPrompt, narrationPromptId, '  Продукты   "на неделю"  и чай ')),
    );
    puts = ledgerPuts();
    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({
      message: 'fix(ledger): edit narration — 2026-12-03 ВкусВилл "Экспресс"',
      sha: "sha-2",
    });

    edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(narrationPromptId);
    const successText = String(edit.text);
    expect(successText).toContain("✅ <b>Операция исправлена</b>");
    expect(successText).toContain("\\&quot;на неделю\\&quot; и чай");
    expect(successText).toContain("<b>Изменено:</b> Описание");
    expect(h.ledgerContent()).toContain(
      '2026-12-03 * "ВкусВилл \\"Экспресс\\"" "Продукты \\"на неделю\\" и чай"',
    );

    const finalTx = parseTransactions(h.ledgerContent()).find(
      (tx) => tx.narration === 'Продукты "на неделю" и чай',
    );
    expect(finalTx?.payee).toBe('ВкусВилл "Экспресс"');
    expect(parseTransactions(h.ledgerContent())).toHaveLength(4);
    const finalBlock = parseTransactionBlocks(h.ledgerContent()).find(
      (block) => block.transaction.narration === 'Продукты "на неделю" и чай',
    );
    expect(buttonsOf(edit)).toEqual([`edit:${finalBlock?.id}`, "last"]);
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("Reply с фото или командой на подсказку не вызывает LLM и не меняет ledger", async () => {
    const target = blockAt(3);
    const promptId = 730;

    await expectOk(await postWebhook(h, callbackUpdate(`eda:${target.id}`, { messageId: promptId })));
    const promptText = String(lastPayload(h, "editMessageText").text);

    // Фото в ответ на подсказку: отклоняется без скачивания, LLM и GitHub-записи.
    await expectOk(await postWebhook(h, photoReplyUpdate(promptText, promptId)));
    expect(lastText(h)).toContain("пришлите новое значение обычным текстом (без фото)");
    expect(lastText(h)).toContain("<code>ledger.beancount</code> не изменён");
    expect(payloadsOf(h, "getFile")).toHaveLength(0);
    expect(h.llmRequests).toHaveLength(0);
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(allLogs(h)).toContain("photo_reply_rejected");

    // Команда в Reply обрабатывается как обычная команда, а не как значение поля.
    const sentBefore = payloadsOf(h, "sendMessage").length;
    await expectOk(await postWebhook(h, replyUpdate(promptText, promptId, "/last")));
    expect(payloadsOf(h, "sendMessage")).toHaveLength(sentBefore + 1);
    const list = lastPayload(h, "sendMessage");
    expect(String(list.text)).toContain("Последние записи в ledger.beancount");
    expect(String(list.text)).toContain("Кофе в кампусе");
    expect(buttonsOf(list).some((data) => data.startsWith("edit:"))).toBe(true);
    expect(h.llmRequests).toHaveLength(0);
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
  });

  it("чужие callback-кнопки этапа 6 отклоняются без GitHub и LLM", async () => {
    const id = blockAt(3).id;
    const dataList = [
      `edit:${id}`,
      `del:${id}`,
      `dely:${id}`,
      `edx:${id}`,
      `eda:${id}`,
      `edd:${id}`,
      `edp:${id}`,
      `edn:${id}`,
      `edc:${id}`,
      `edcs:${id}:Expenses:Cafe`,
      "last",
    ];

    for (const data of dataList) {
      await expectOk(
        await postWebhook(h, callbackUpdate(data, { from: { id: 777 }, chatId: 777, messageId: 888 })),
      );
    }

    const answers = payloadsOf(h, "answerCallbackQuery");
    expect(answers).toHaveLength(dataList.length);
    for (const answer of answers) expect(answer.text).toBe("Нет доступа.");
    expect(h.telegramCalls.every((call) => call.method === "answerCallbackQuery")).toBe(true);
    expect(h.githubOps).toHaveLength(0);
    expect(h.llmRequests).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(allLogs(h)).toContain('"event":"access_denied"');
    expectNoSecretsInLogs(h);
  });

  it("ошибка авторизации GitHub (401) при правке и удалении: понятное сообщение, ledger не изменён", async () => {
    const target = blockAt(3);
    const promptId = 740;

    await expectOk(await postWebhook(h, callbackUpdate(`eda:${target.id}`, { messageId: promptId })));
    const promptText = String(lastPayload(h, "editMessageText").text);

    // Reply на подсказку с неверным токеном Worker'а.
    await expectOk(
      await postWebhook(h, replyUpdate(promptText, promptId, "350"), { GITHUB_TOKEN: "wrong-token" }),
    );
    const sent = lastPayload(h, "sendMessage");
    expect(sent.chat_id).toBe(ALLOWED_USER);
    expect(String(sent.text)).toContain("⚠️ GitHub отклонил доступ");
    expect(String(sent.text)).toContain("<code>GITHUB_TOKEN</code>");
    expect(String(sent.text)).toContain("Contents: Read and write");
    expect(String(sent.text)).toContain("Запись не выполнена.");
    expect(buttonsOf(sent)).toEqual(["last"]);
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);

    // Callback удаления с неверным токеном Worker'а.
    await expectOk(
      await postWebhook(h, callbackUpdate(`dely:${target.id}`, { messageId: 741 }), {
        GITHUB_TOKEN: "wrong-token",
      }),
    );
    const edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(741);
    expect(String(edit.text)).toContain("⚠️ GitHub отклонил доступ");
    expect(String(edit.text)).toContain("Запись не выполнена.");
    expect(buttonsOf(edit)).toEqual(["last"]);
    expect(ledgerPuts()).toHaveLength(0);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("конфликт версий GitHub (409) при удалении: 4 попытки, понятное сообщение, ledger не перезаписан", async () => {
    const target = blockAt(3);
    h.githubBeforePut = (path) =>
      path === "ledger.beancount"
        ? jsonResponse({ message: "ledger.beancount does not match sha" }, 409)
        : null;

    await expectOk(await postWebhook(h, callbackUpdate(`dely:${target.id}`, { messageId: 742 })));

    expect(h.githubOps.filter((op) => op.method === "GET" && op.path === "ledger.beancount")).toHaveLength(4);
    expect(ledgerPuts()).toHaveLength(4);
    expect(ledgerPuts().map((op) => op.sha)).toEqual(["sha-1", "sha-1", "sha-1", "sha-1"]);

    const edit = lastPayload(h, "editMessageText");
    expect(edit.message_id).toBe(742);
    const text = String(edit.text);
    expect(text).toContain("⚠️ <code>ledger.beancount</code> изменился во время обработки");
    expect(text).toContain("конфликт версий GitHub");
    expect(text).toContain("Повторите операцию ещё раз — данные не потеряны.");
    expect(buttonsOf(edit)).toEqual(["last"]);
    expect(h.ledgerContent()).toBe(SAMPLE_LEDGER);
    expect(h.llmRequests).toHaveLength(0);
    expect(allLogs(h)).toContain("ledger_conflict_retry");
    expectNoSecretsInLogs(h);
  });

  it("если Telegram не дал отредактировать сообщение с кнопками, ответ отправляется новым сообщением", async () => {
    const target = blockAt(3);
    h.failTelegram("editMessageText", 1);

    await expectOk(await postWebhook(h, callbackUpdate(`edx:${target.id}`, { messageId: 750 })));

    expect(payloadsOf(h, "editMessageText")).toHaveLength(1);
    const sent = payloadsOf(h, "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chat_id).toBe(ALLOWED_USER);
    expect(String(sent[0]?.text ?? "")).toContain("✖️ <b>Действие отменено.</b>");
    expect(buttonsOf(sent[0] ?? {})).toEqual(["last"]);
    expect(allLogs(h)).toContain("edit_message_failed");
    expect(h.githubOps).toHaveLength(0);
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });

  it("/stats после правки суммы и удаления операции пересчитывает расходы месяца", async () => {
    const cafe = blockAt(3); // 220.00 RUB
    const vkusvill = blockAt(2); // 1280.50 RUB
    const promptId = 770;

    // Меняем сумму кофе 220 → 500.
    await expectOk(await postWebhook(h, callbackUpdate(`eda:${cafe.id}`, { messageId: promptId })));
    const promptText = String(lastPayload(h, "editMessageText").text);
    await expectOk(await postWebhook(h, replyUpdate(promptText, promptId, "500")));
    // Удаляем продукты 1280.50.
    await expectOk(await postWebhook(h, callbackUpdate(`dely:${vkusvill.id}`, { messageId: 771 })));
    expect(parseTransactions(h.ledgerContent())).toHaveLength(3);
    expect(h.llmRequests).toHaveLength(0);

    await expectOk(await postWebhook(h, messageUpdate({ text: "/stats" })));

    const photos = payloadsOf(h, "sendPhoto");
    expect(photos).toHaveLength(1);
    expect(photos[0]?.caption).toBe("📊 Расходы за декабрь 2026");
    const photoUrl = new URL(String(photos[0]?.photo));
    const chart = JSON.parse(photoUrl.searchParams.get("chart") ?? "{}") as {
      data: { labels: string[]; datasets: Array<{ data: number[] }> };
    };
    expect(chart.data.labels).toEqual(["Кафе и перекусы"]);
    expect(chart.data.datasets[0]?.data).toEqual([500]);

    const summary = lastText(h);
    expect(summary).toContain("📊 <b>Расходы за декабрь 2026</b>");
    expect(summary).toContain("Всего: <b>500,00 ₽</b> · 1 операция");
    expect(summary).toContain("• Кафе и перекусы — <b>500,00 ₽</b> (100,0%)");
    expect(summary).toContain("Доходы за месяц: <b>4 500,00 ₽</b>");
    expect(summary).toContain("Баланс (доходы − расходы): <b>+4 000,00 ₽</b>");
    expect(summary).toContain("Хороший баланс");
    expect(summary).not.toContain("Продукты");
    expect(summary).not.toContain("Стипендия");
    expect(h.llmRequests).toHaveLength(0);
    expectNoSecretsInLogs(h);
  });
});

describe("Сквозной демо-сценарий для submission_docs/03", () => {
  it("кейсы 1, 2, 4 → /stats (4 670,50 ₽, 5 операций) → /last (5 записей)", async () => {
    h.queueExtraction(
      extraction({
        payee: "Шаверма у метро",
        narration: "Шаверма и чай",
        amount: 340,
        target_account: "Expenses:Cafe",
        confidence: 0.95,
      }),
    );
    h.queueExtraction(
      extraction({
        payee: "Инвитро",
        narration: "Анализы",
        amount: 1590,
        target_account: "Expenses:Health",
        confidence: 0.93,
      }),
    );
    h.queueExtraction(
      extraction({
        payee: "ВкусВилл",
        narration: "Продукты",
        amount: 1240,
        target_account: "Expenses:Groceries",
        confidence: 0.9,
      }),
    );

    await expectOk(await postWebhook(h, messageUpdate({ text: "Шаверма и чай у метро 340р" })));
    await expectOk(
      await postWebhook(h, photoMessage("Сдал анализы в Инвитро, 1 590 ₽, оплатил картой")),
    );
    await expectOk(await postWebhook(h, photoMessage()));

    // Три операции — три коммита в ledger, каждый следующий использует sha предыдущего.
    expect(h.llmRequests).toHaveLength(3);
    const ledgerPuts = h.githubOps.filter((op) => op.method === "PUT" && op.path === "ledger.beancount");
    expect(ledgerPuts.map((op) => op.sha)).toEqual(["sha-1", "sha-2", "sha-3"]);
    expect(ledgerPuts.map((op) => op.message)).toEqual([
      "feat(ledger): add expense 340.00 RUB — Шаверма у метро",
      "feat(ledger): add expense 1590.00 RUB — Инвитро",
      "feat(ledger): add expense 1240.00 RUB — ВкусВилл",
    ]);
    expect(parseTransactions(h.ledgerContent())).toHaveLength(7);
    // Ни одна из трёх операций не потребовала подтверждения.
    expect([...h.files.keys()].filter((path) => path.startsWith(".assistant/"))).toEqual([]);

    // /stats: диаграмма и сводка за декабрь 2026.
    await expectOk(await postWebhook(h, messageUpdate({ text: "/stats" })));
    expect(h.llmRequests).toHaveLength(3);
    const photos = payloadsOf(h, "sendPhoto");
    expect(photos).toHaveLength(1);
    const chartUrl = new URL(String(photos[0]?.photo));
    const chart = JSON.parse(chartUrl.searchParams.get("chart") ?? "{}") as {
      data: { labels: string[]; datasets: Array<{ data: number[] }> };
    };
    expect(chart.data.labels).toEqual(["Продукты", "Здоровье", "Кафе и перекусы"]);
    expect(chart.data.datasets[0]?.data).toEqual([2520.5, 1590, 560]);

    const summary = lastText(h);
    expect(summary).toContain("📊 <b>Расходы за декабрь 2026</b>");
    expect(summary).toContain("Всего: <b>4 670,50 ₽</b> · 5 операций");
    expect(summary).toContain("• Продукты — <b>2 520,50 ₽</b> (54,0%)");
    expect(summary).toContain("• Здоровье — <b>1 590,00 ₽</b> (34,0%)");
    expect(summary).toContain("• Кафе и перекусы — <b>560,00 ₽</b> (12,0%)");
    // Доход 4500 из sample-ledger меньше расходов 4670,50 → предупреждение о перерасходе.
    expect(summary).toContain("Доходы за месяц: <b>4 500,00 ₽</b>");
    expect(summary).toContain("Баланс (доходы − расходы): <b>−170,50 ₽</b>");
    expect(summary).toContain("Расходы превышают доходы на 170,50 ₽");
    expect(summary).toContain("Вы тратите больше, чем получаете");
    expect(summary).toContain("Крупнейшая категория — «Продукты»");

    // /last: ровно 5 последних записей в обратном порядке.
    await expectOk(await postWebhook(h, messageUpdate({ text: "/last" })));
    const last = lastText(h);
    expect(last).toContain("📒 <b>Последние 5 записей в ledger.beancount</b>");
    expect(last.split("<pre>").length - 1).toBe(5);
    const blocks = [
      "2026-12-25 * &quot;ВкусВилл&quot; &quot;Продукты&quot;",
      "2026-12-25 * &quot;Инвитро&quot; &quot;Анализы&quot;",
      "2026-12-25 * &quot;Шаверма у метро&quot; &quot;Шаверма и чай&quot;",
      "2026-12-05 * &quot;ИТМО&quot; &quot;Кофе в кампусе&quot;",
      "2026-12-03 * &quot;ВкусВилл&quot; &quot;Продукты на неделю&quot;",
    ];
    let previousIndex = -1;
    for (const block of blocks) {
      const index = last.indexOf(block);
      expect(index, `ожидался блок ${block}`).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
    expect(last).not.toContain("Стипендия за ноябрь");
    expect(last).not.toContain("Начальный остаток");
    expectNoSecretsInLogs(h);
  });
});
