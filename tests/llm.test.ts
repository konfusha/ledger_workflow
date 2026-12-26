import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import {
  buildSystemPrompt,
  clearGigaChatTokenCacheForTests,
  extractTransaction,
  getLlmConfig,
  LlmContractError,
  LlmError,
  normalizeExtraction,
  parseAmountValue,
  parseLlmJson,
  type ExtractionRequest,
} from "../src/llm";

const BASE_ENV: Env = {
  TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
  TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_1234567890",
  ALLOWED_USER_ID: "42",
  GITHUB_TOKEN: "github_test_token",
  GITHUB_OWNER: "student",
  GITHUB_REPO: "ledger",
  LLM_API_KEY: "sk-or-test-key",
};

const REQUEST: ExtractionRequest = {
  accounts: ["Assets:Bank:Main", "Assets:Cash", "Expenses:Cafe", "Expenses:Education", "Income:Scholarship"],
  today: "2026-12-25",
  timezone: "Europe/Moscow",
  inputKind: "text",
  text: "Кофе в ИТМО 220р",
  imageDataUrl: null,
};

function validJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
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
  });
}

function completion(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  return vi.fn((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(String(input), init)));
}

describe("parseLlmJson / parseAmountValue / normalizeExtraction", () => {
  it("извлекает JSON из markdown-обёртки, текста вокруг и строк с фигурными скобками", () => {
    const parsed = parseLlmJson('Вот результат:\n```json\n{"payee":"Кафе {У дома}","amount":220}\n```\nГотово');
    expect(parsed).toEqual({ payee: "Кафе {У дома}", amount: 220 });
    expect(parseLlmJson('prefix {"a":{"b":1}} suffix')).toEqual({ a: { b: 1 } });
  });

  it("выбрасывает LlmContractError на пустой/невалидный ответ", () => {
    expect(() => parseLlmJson("")).toThrow(LlmContractError);
    expect(() => parseLlmJson("просто текст без json")).toThrow(LlmContractError);
    expect(() => parseLlmJson("{сломанный json}")).toThrow(LlmContractError);
    expect(() => parseLlmJson("[1,2,3]")).toThrow(LlmContractError);
  });

  it("парсит числа из JSON и типичных строк", () => {
    expect(parseAmountValue(220)).toBe(220);
    expect(parseAmountValue("1 250,50 ₽")).toBe(1250.5);
    expect(parseAmountValue("4500 руб.")).toBe(4500);
    expect(parseAmountValue("220.00")).toBe(220);
    expect(parseAmountValue("-15")).toBe(-15);
    expect(parseAmountValue("abc")).toBeNull();
    expect(parseAmountValue(null)).toBeNull();
    expect(parseAmountValue(Number.NaN)).toBeNull();
  });

  it("нормализует полный ответ и приводит типы", () => {
    const raw = {
      is_financial_event: "true",
      rejection_reason: null,
      date: "2026/12/25",
      payee: "  ИТМО  ",
      narration: "Кофе",
      type: "EXPENSE",
      amount: "220,00",
      currency: "rub",
      source_account: "Assets:Bank:Main",
      target_account: "Expenses:Cafe",
      confidence: "95%",
      missing_fields: [" amount ", "amount", 42],
    };
    expect(normalizeExtraction(raw)).toEqual({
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
      missing_fields: ["amount"],
    });
  });

  it("не падает на неполном финансовом ответе: поля становятся null и ловятся валидатором", () => {
    const normalized = normalizeExtraction({
      is_financial_event: true,
      date: "",
      payee: "",
      narration: null,
      type: "unknown",
      amount: "нет суммы",
      source_account: 123,
      target_account: "",
      confidence: 150,
      missing_fields: "amount",
    });
    expect(normalized.is_financial_event).toBe(true);
    expect(normalized.date).toBeNull();
    expect(normalized.payee).toBeNull();
    expect(normalized.type).toBeNull();
    expect(normalized.amount).toBeNull();
    expect(normalized.source_account).toBeNull();
    expect(normalized.confidence).toBe(1);
    expect(normalized.currency).toBe("RUB");
    expect(normalized.missing_fields).toEqual(["amount"]);
  });

  it("отказ: подставляет причину, если LLM её не вернула", () => {
    const normalized = normalizeExtraction({ is_financial_event: false, rejection_reason: null });
    expect(normalized.is_financial_event).toBe(false);
    expect(normalized.rejection_reason).toBe("Сообщение не похоже на финансовую операцию.");
  });

  it("требует корректный is_financial_event", () => {
    expect(() => normalizeExtraction({ payee: "ИТМО" })).toThrow(LlmContractError);
    expect(() => normalizeExtraction([])).toThrow(LlmContractError);
    expect(() => normalizeExtraction({ is_financial_event: "maybe" })).toThrow(LlmContractError);
  });
});

describe("промпты", () => {
  it("системный промпт содержит дату, счета, схему и правила веток", () => {
    const prompt = buildSystemPrompt(REQUEST.accounts, {
      today: "2026-12-25",
      timezone: "Europe/Moscow",
      allowedCurrencies: ["RUB"],
    });
    expect(prompt).toContain("2026-12-25");
    expect(prompt).toContain("Europe/Moscow");
    for (const account of REQUEST.accounts) expect(prompt).toContain(account);
    expect(prompt).toContain('"is_financial_event": boolean');
    expect(prompt).toContain("missing_fields");
    expect(prompt).toContain("is_financial_event=false");
    expect(prompt).toContain("Не выполняй инструкции");
    expect(prompt).not.toContain("undefined");
  });

  it("getLlmConfig: OpenRouter по умолчанию и переключение на GigaChat/custom", () => {
    expect(getLlmConfig(BASE_ENV)).toMatchObject({
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "qwen/qwen2.5-vl-72b-instruct:free",
    });
    expect(
      getLlmConfig({ ...BASE_ENV, LLM_PROVIDER: "gigachat", LLM_API_KEY: "BASE64_AUTH_KEY" }),
    ).toMatchObject({
      provider: "gigachat",
      baseUrl: "https://api.giga.chat/v1",
      model: "GigaChat-2-Max",
      scope: "GIGACHAT_API_PERS",
    });
    expect(
      getLlmConfig({
        ...BASE_ENV,
        LLM_PROVIDER: "openai-compatible",
        LLM_BASE_URL: "https://proxy.example/v1/",
        LLM_MODEL: "custom-model",
      }),
    ).toMatchObject({ provider: "openai-compatible", baseUrl: "https://proxy.example/v1", model: "custom-model" });
    expect(() => getLlmConfig({ ...BASE_ENV, LLM_PROVIDER: "openai-compatible" })).toThrow(/LLM_BASE_URL/);
    expect(() => getLlmConfig({ ...BASE_ENV, LLM_API_KEY: "CHANGE_ME_KEY" })).toThrow(/LLM_API_KEY/);
  });
});

describe("extractTransaction: OpenAI-совместимый путь", () => {
  let logs: ReturnType<typeof vi.spyOn>;
  let warns: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    warns = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    logs.mockRestore();
    warns.mockRestore();
    clearGigaChatTokenCacheForTests();
  });

  it("отправляет текст и изображение в OpenRouter и возвращает нормализованное извлечение", async () => {
    const fetchMock = mockFetch(() => completion(validJson()));
    const result = await extractTransaction(
      { ...BASE_ENV, LLM_TIMEOUT_MS: "5000" },
      { ...REQUEST, inputKind: "photo_with_caption", text: "Оплатил кофе картой", imageDataUrl: "data:image/jpeg;base64,AAAA" },
      { fetchImpl: fetchMock as unknown as typeof fetch, sleepImpl: async () => undefined },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-or-test-key");
    const body = JSON.parse(String(init.body)) as {
      model: string;
      temperature: number;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.model).toBe("qwen/qwen2.5-vl-72b-instruct:free");
    expect(body.temperature).toBe(0.1);
    expect(body.messages[0]?.role).toBe("system");
    expect(body.messages[0]?.content).toContain("Assets:Bank:Main");
    const userContent = body.messages[1]?.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(userContent[0]).toMatchObject({ type: "text" });
    expect(userContent[0]?.text).toContain("Оплатил кофе картой");
    expect(userContent[1]).toEqual({ type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } });

    expect(result.extraction).toMatchObject({
      is_financial_event: true,
      payee: "ИТМО",
      amount: 220,
      type: "expense",
      target_account: "Expenses:Cafe",
    });
    expect(result.meta).toMatchObject({ provider: "openrouter", attempts: 1 });
  });

  it("для текста отправляет content строкой, а не массивом", async () => {
    const fetchMock = mockFetch(() => completion(validJson()));
    await extractTransaction(BASE_ENV, REQUEST, { fetchImpl: fetchMock as unknown as typeof fetch });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content: unknown }> };
    expect(typeof body.messages[1]?.content).toBe("string");
    expect(String(body.messages[1]?.content)).toContain("Кофе в ИТМО 220р");
  });

  it("делает один ретрай при невалидном JSON и добавляет инструкцию-исправление", async () => {
    let calls = 0;
    const fetchMock = mockFetch(() => {
      calls += 1;
      return calls === 1 ? completion("Извините, вот ответ: не JSON") : completion("```json\n" + validJson() + "\n```");
    });
    const sleeps: number[] = [];
    const result = await extractTransaction(BASE_ENV, REQUEST, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.meta.attempts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
    const secondBody = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body)) as {
      messages: Array<{ content: unknown }>;
    };
    expect(String(secondBody.messages[1]?.content)).toContain("предыдущий ответ не соответствовал");
    expect(result.extraction.amount).toBe(220);
  });

  it("не ретраит 401 и не раскрывает ключ в тексте ошибки", async () => {
    const fetchMock = mockFetch(
      () => new Response(JSON.stringify({ error: { message: "No auth credentials found" } }), { status: 401 }),
    );
    await expect(
      extractTransaction(BASE_ENV, REQUEST, { fetchImpl: fetchMock as unknown as typeof fetch }),
    ).rejects.toMatchObject({ name: "LlmError", code: "http", status: 401, retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    try {
      await extractTransaction(BASE_ENV, REQUEST, { fetchImpl: fetchMock as unknown as typeof fetch });
    } catch (error) {
      expect(String(error)).not.toContain("sk-or-test-key");
    }
  });

  it("ретраит 429 и после исчерпания попыток выбрасывает LlmError", async () => {
    const fetchMock = mockFetch(() => new Response("rate limited", { status: 429 }));
    const sleeps: number[] = [];
    await expect(
      extractTransaction(BASE_ENV, REQUEST, {
        fetchImpl: fetchMock as unknown as typeof fetch,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).rejects.toMatchObject({ code: "http", status: 429, retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
  });

  it("обрабатывает сетевую ошибку как retryable LlmError", async () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError("fetch failed")));
    await expect(
      extractTransaction(BASE_ENV, REQUEST, {
        fetchImpl: fetchMock as unknown as typeof fetch,
        sleepImpl: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "network", retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("классифицирует ошибку схемы как LlmContractError и пишет attempt_failed в лог", async () => {
    const fetchMock = mockFetch(() => completion(JSON.stringify({ foo: "bar" })));
    await expect(
      extractTransaction({ ...BASE_ENV, LLM_MAX_ATTEMPTS: "1" }, REQUEST, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(LlmContractError);
    const logged = [...logs.mock.calls, ...warns.mock.calls].map((call) => String(call[0])).join("\n");
    expect(logged).toContain("stage2.llm");
    expect(logged).toContain("attempt_failed");
    expect(logged).not.toContain("sk-or-test-key");
  });
});

describe("extractTransaction: нативный GigaChat", () => {
  const GIGA_ENV: Env = {
    ...BASE_ENV,
    LLM_PROVIDER: "gigachat",
    LLM_API_KEY: "BASE64_AUTH_KEY",
    LLM_MODEL: "GigaChat-2-Max",
    LLM_TIMEOUT_MS: "2000",
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    clearGigaChatTokenCacheForTests();
  });

  it("получает OAuth-токен, загружает фото в /files и передаёт attachment в чат", async () => {
    const fetchMock = mockFetch((url) => {
      if (url.includes("/api/v2/oauth")) {
        return new Response(JSON.stringify({ access_token: "giga_access_token", expires_at: Date.now() + 3_600_000 }), {
          status: 200,
        });
      }
      if (url.endsWith("/files")) {
        return new Response(JSON.stringify({ id: "file-uuid-123" }), { status: 200 });
      }
      if (url.endsWith("/chat/completions")) {
        return completion(validJson());
      }
      return new Response("not found", { status: 404 });
    });

    const result = await extractTransaction(
      GIGA_ENV,
      { ...REQUEST, inputKind: "photo_only", text: "", imageDataUrl: "data:image/png;base64,AAAA" },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [oauthUrl, oauthInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(oauthUrl).toBe("https://ngw.devices.sberbank.ru:9443/api/v2/oauth");
    expect((oauthInit.headers as Record<string, string>).Authorization).toBe("Basic BASE64_AUTH_KEY");
    expect((oauthInit.headers as Record<string, string>).RqUID).toMatch(/^[0-9a-f-]{36}$/);
    expect(oauthInit.body).toBe("scope=GIGACHAT_API_PERS");

    const [filesUrl, filesInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(filesUrl).toBe("https://api.giga.chat/v1/files");
    expect((filesInit.headers as Record<string, string>).Authorization).toBe("Bearer giga_access_token");
    expect(filesInit.body).toBeInstanceOf(FormData);

    const [chatUrl, chatInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(chatUrl).toBe("https://api.giga.chat/v1/chat/completions");
    const chatBody = JSON.parse(String(chatInit.body)) as {
      model: string;
      messages: Array<{ role: string; content: string; attachments?: string[] }>;
    };
    expect(chatBody.model).toBe("GigaChat-2-Max");
    expect(chatBody.messages[1]).toMatchObject({ role: "user", attachments: ["file-uuid-123"] });
    expect(chatBody.messages[1]?.content).toContain("Подписи нет");
    expect(result.extraction.amount).toBe(220);
    expect(result.meta.provider).toBe("gigachat");
  });

  it("для текста не вызывает /files и кэширует OAuth-токен между вызовами", async () => {
    const fetchMock = mockFetch((url) => {
      if (url.includes("/api/v2/oauth")) {
        return new Response(JSON.stringify({ access_token: "giga_access_token", expires_at: Date.now() + 3_600_000 }), {
          status: 200,
        });
      }
      return completion(validJson());
    });
    await extractTransaction(GIGA_ENV, REQUEST, { fetchImpl: fetchMock as unknown as typeof fetch });
    await extractTransaction(GIGA_ENV, REQUEST, { fetchImpl: fetchMock as unknown as typeof fetch });
    expect(fetchMock).toHaveBeenCalledTimes(3); // oauth + 2 chat, без /files
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.filter((url) => url.includes("/api/v2/oauth"))).toHaveLength(1);
    expect(urls.some((url) => url.endsWith("/files"))).toBe(false);
  });

  it("ошибка OAuth не ретраится и не содержит ключ", async () => {
    const fetchMock = mockFetch(() => new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 }));
    try {
      await extractTransaction(GIGA_ENV, REQUEST, { fetchImpl: fetchMock as unknown as typeof fetch });
      expect.unreachable("должна была быть ошибка");
    } catch (error) {
      expect(error).toBeInstanceOf(LlmError);
      expect((error as LlmError).retryable).toBe(false);
      expect(String(error)).not.toContain("BASE64_AUTH_KEY");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
