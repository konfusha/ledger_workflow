import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  getPendingRecord,
  isValidPendingId,
  pendingFilePath,
  readLedgerOrInitialize,
  savePendingRecord,
  type GitHubConfig,
} from "../src/github";
import { STARTER_LEDGER } from "../src/config";
import {
  appendTransactionToLedger,
  changeTransactionAmount,
  deleteTransactionBlock,
  formatBeancountTransaction,
  parseTransactionBlocks,
  parseTransactions,
  transactionBlockId,
} from "../src/beancount";
import type { TransactionDraft } from "../src/types";
import { base64EncodeUtf8 } from "../src/utils";

const CONFIG: GitHubConfig = {
  token: "ghp_test_token_not_real",
  owner: "student",
  repo: "ledger",
  branch: "main",
  ledgerPath: "ledger.beancount",
  pendingDir: ".assistant",
  apiBaseUrl: "https://api.github.com",
};

interface StoredFile {
  content: string;
  sha: string;
  commitSha: string;
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

/**
 * In-memory модель GitHub Contents API.
 * Хранит файлы, проверяет sha при PUT и умеет имитировать конкурентную запись.
 */
class FakeGitHub {
  files = new Map<string, StoredFile>();
  requests: RecordedRequest[] = [];
  counter = 0;
  beforePut: ((path: string, body: Record<string, unknown>) => Response | null) | null = null;

  putDirect(path: string, content: string): StoredFile {
    const stored = this.nextFile(content);
    this.files.set(path, stored);
    return stored;
  }

  private nextFile(content: string): StoredFile {
    this.counter += 1;
    return {
      content,
      sha: `content-sha-${this.counter}`,
      commitSha: `commit-sha-${this.counter}`,
    };
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = (init.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init.body === "string" ? init.body : null;
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
    this.requests.push({ method, url: url.toString(), headers, body });

    if (headers.Authorization !== `Bearer ${CONFIG.token}`) {
      return this.json({ message: "Bad credentials" }, 401);
    }

    const prefix = `/repos/${CONFIG.owner}/${CONFIG.repo}/contents/`;
    if (!url.pathname.startsWith(prefix)) return this.json({ message: "Not Found" }, 404);
    const path = url.pathname
      .slice(prefix.length)
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");

    if (method === "GET") {
      const file = this.files.get(path);
      if (!file) return this.json({ message: "Not Found" }, 404);
      const base64 = base64EncodeUtf8(file.content).replace(/(.{60})/g, "$1\n");
      return this.json({
        type: "file",
        path,
        sha: file.sha,
        size: new TextEncoder().encode(file.content).length,
        encoding: "base64",
        content: base64,
      });
    }

    if (method === "PUT") {
      if (!body) return this.json({ message: "Bad Request" }, 400);
      const hookResponse = this.beforePut?.(path, body) ?? null;
      if (hookResponse) return hookResponse;

      const existing = this.files.get(path);
      if (existing) {
        if (typeof body.sha !== "string" || body.sha !== existing.sha) {
          return this.json(
            { message: `${path} does not match ${existing.sha} (current ${body.sha ?? "none"})` },
            409,
          );
        }
      } else if (typeof body.sha === "string") {
        return this.json({ message: `${path} does not exist (sha given)` }, 422);
      }

      const content = new TextDecoder().decode(
        Uint8Array.from(atob(String(body.content ?? "")), (char) => char.charCodeAt(0)),
      );
      const stored = this.nextFile(content);
      this.files.set(path, stored);
      return this.json({
        content: { sha: stored.sha, path },
        commit: { sha: stored.commitSha },
      });
    }

    return this.json({ message: "Not Found" }, 404);
  });

  get client(): GitHubClient {
    return new GitHubClient(CONFIG, { fetchImpl: this.fetch as unknown as typeof fetch });
  }

  get puts(): RecordedRequest[] {
    return this.requests.filter((request) => request.method === "PUT");
  }

  get gets(): RecordedRequest[] {
    return this.requests.filter((request) => request.method === "GET");
  }
}

function coffeeDraft(overrides: Partial<TransactionDraft> = {}): TransactionDraft {
  return {
    date: "2026-12-25",
    payee: "ИТМО",
    narration: "Кофе",
    type: "expense",
    amount: 220,
    currency: "RUB",
    source_account: "Assets:Bank:Main",
    target_account: "Expenses:Cafe",
    ...overrides,
  };
}

function sampleLedger(extra = ""): string {
  return `${STARTER_LEDGER.trimEnd()}\n\n2026-12-05 * "ИТМО" "Кофе в кампусе"\n  Expenses:Cafe    220.00 RUB\n  Assets:Bank:Main\n${extra}`;
}

const sleepNoop = async (): Promise<void> => undefined;

describe("GitHubClient: Contents API", () => {
  let fake: FakeGitHub;

  beforeEach(() => {
    fake = new FakeGitHub();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("getFile возвращает null на 404 и не считает это ошибкой", async () => {
    const client = fake.client;
    await expect(client.getFile("ledger.beancount")).resolves.toBeNull();
    expect(fake.requests).toHaveLength(1);
    const [request] = fake.requests;
    expect(request?.method).toBe("GET");
    expect(request?.url).toBe("https://api.github.com/repos/student/ledger/contents/ledger.beancount?ref=main");
    expect(request?.headers.Authorization).toBe(`Bearer ${CONFIG.token}`);
    expect(request?.headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
  });

  it("getFile декодирует base64 с переносами строк и возвращает sha/size", async () => {
    const content = 'option "title" "Личный учёт"\n; русский текст\n';
    const stored = fake.putDirect("ledger.beancount", content);
    const file = await fake.client.getFile("ledger.beancount");
    expect(file).toEqual({
      path: "ledger.beancount",
      sha: stored.sha,
      content,
      size: new TextEncoder().encode(content).length,
    });
  });

  it("getFile кодирует сегменты пути и корректно читает вложенные файлы", async () => {
    fake.putDirect(".assistant/pending/abc.json", "{}");
    const file = await fake.client.getFile(".assistant/pending/abc.json");
    expect(file?.content).toBe("{}");
    expect(fake.requests[0]?.url).toContain("/contents/.assistant/pending/abc.json?ref=main");
  });

  it("getFile превращает 401/403 в GitHubAuthError, а прочие ошибки — в GitHubError", async () => {
    const unauthorized = new FakeGitHub();
    unauthorized.fetch.mockImplementation(async () => new Response('{"message":"Bad credentials"}', { status: 401 }));
    await expect(unauthorized.client.getFile("ledger.beancount")).rejects.toBeInstanceOf(GitHubAuthError);

    const broken = new FakeGitHub();
    broken.fetch.mockImplementation(async () => new Response('{"message":"Server Error"}', { status: 500 }));
    await expect(broken.client.getFile("ledger.beancount")).rejects.toMatchObject({
      name: "GitHubError",
      kind: "api",
      status: 500,
    });

    const notAFile = new FakeGitHub();
    notAFile.fetch.mockImplementation(
      async () => new Response(JSON.stringify([{ name: "ledger.beancount", type: "file" }]), { status: 200 }),
    );
    await expect(notAFile.client.getFile("ledger.beancount")).rejects.toMatchObject({ kind: "api" });

    const badJson = new FakeGitHub();
    badJson.fetch.mockImplementation(async () => new Response("<html>oops</html>", { status: 200 }));
    await expect(badJson.client.getFile("ledger.beancount")).rejects.toMatchObject({ kind: "api" });
  });

  it("putFile создаёт файл без sha и обновляет существующий только с актуальным sha", async () => {
    const client = fake.client;
    const created = await client.putFile({
      path: ".assistant/pending/abc.json",
      content: "first",
      message: "chore: create",
    });
    expect(created).toMatchObject({ contentSha: "content-sha-1", commitSha: "commit-sha-1" });

    const firstPut = fake.puts[0];
    expect(firstPut?.body).toMatchObject({
      message: "chore: create",
      branch: "main",
      content: base64EncodeUtf8("first"),
    });
    expect(firstPut?.body).not.toHaveProperty("sha");

    const updated = await client.putFile({
      path: ".assistant/pending/abc.json",
      content: "second",
      message: "chore: update",
      sha: created.contentSha,
    });
    expect(updated.contentSha).not.toBe(created.contentSha);
    expect(fake.puts[1]?.body?.sha).toBe(created.contentSha);
    expect(fake.files.get(".assistant/pending/abc.json")?.content).toBe("second");
  });

  it("putFile с устаревшим sha или без sha для существующего файла даёт GitHubConflictError", async () => {
    fake.putDirect("ledger.beancount", "old");
    const client = fake.client;
    await expect(
      client.putFile({ path: "ledger.beancount", content: "new", message: "update" }),
    ).rejects.toBeInstanceOf(GitHubConflictError);
    await expect(
      client.putFile({ path: "ledger.beancount", content: "new", message: "update", sha: "wrong-sha" }),
    ).rejects.toBeInstanceOf(GitHubConflictError);
    expect(fake.files.get("ledger.beancount")?.content).toBe("old");
  });

  it("putFile отклоняет слишком большой файл до сетевого запроса", async () => {
    const huge = "x".repeat(900_001);
    await expect(
      fake.client.putFile({ path: "ledger.beancount", content: huge, message: "too big" }),
    ).rejects.toMatchObject({ kind: "too_large" });
    expect(fake.requests).toHaveLength(0);
  });

  it("сетевой сбой fetch превращается в GitHubError(kind=api) и не раскрывает токен", async () => {
    const client = new GitHubClient(CONFIG, {
      fetchImpl: (() => Promise.reject(new TypeError("network down"))) as unknown as typeof fetch,
    });
    try {
      await client.getFile("ledger.beancount");
      expect.unreachable("должна была быть ошибка");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubError);
      expect((error as GitHubError).kind).toBe("api");
      expect(String(error)).not.toContain(CONFIG.token);
    }
  });

  it("commitUrl ведёт на страницу коммита в GitHub", () => {
    expect(fake.client.commitUrl("abc123")).toBe("https://github.com/student/ledger/commit/abc123");
  });
});

describe("readLedgerOrInitialize", () => {
  let fake: FakeGitHub;

  beforeEach(() => {
    fake = new FakeGitHub();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("возвращает существующий ledger и не делает PUT", async () => {
    const stored = fake.putDirect("ledger.beancount", sampleLedger());
    const ledger = await readLedgerOrInitialize(fake.client, { sleepImpl: sleepNoop });
    expect(ledger).toMatchObject({ path: "ledger.beancount", sha: stored.sha, content: stored.content });
    expect(fake.gets).toHaveLength(1);
    expect(fake.puts).toHaveLength(0);
  });

  it("создаёт ledger из STARTER_LEDGER, если файла ещё нет", async () => {
    const ledger = await readLedgerOrInitialize(fake.client, { sleepImpl: sleepNoop });
    expect(ledger.content).toBe(STARTER_LEDGER);
    expect(fake.files.get("ledger.beancount")?.content).toBe(STARTER_LEDGER);
    expect(fake.puts).toHaveLength(1);
    expect(fake.puts[0]?.body?.message).toBe("chore(ledger): initialize ledger.beancount");
    expect(fake.puts[0]?.body).not.toHaveProperty("sha");
    // SHA, возвращённый клиенту, должен совпадать с sha созданного файла,
    // чтобы следующая запись не получила ложный конфликт.
    expect(ledger.sha).toBe(fake.files.get("ledger.beancount")?.sha);
  });

  it("при гонке инициализации (409) перечитывает ledger, созданный другим обработчиком", async () => {
    let raced = false;
    fake.beforePut = (path) => {
      if (path === "ledger.beancount" && !raced) {
        raced = true;
        fake.putDirect(path, "external ledger");
        return new Response('{"message":"sha does not match"}', { status: 409 });
      }
      return null;
    };
    const ledger = await readLedgerOrInitialize(fake.client, { sleepImpl: sleepNoop, retryDelayMs: 1 });
    expect(ledger.content).toBe("external ledger");
    expect(fake.puts).toHaveLength(1); // вторая попытка уже увидела файл и не делала PUT
    expect(fake.gets).toHaveLength(2);
    expect(fake.requests.map((request) => request.method)).toEqual(["GET", "PUT", "GET"]);
  });

  it("пробрасывает ошибку авторизации, не пытаясь создать ledger", async () => {
    fake.fetch.mockImplementation(async () => new Response('{"message":"Bad credentials"}', { status: 401 }));
    await expect(readLedgerOrInitialize(fake.client, { sleepImpl: sleepNoop })).rejects.toBeInstanceOf(GitHubAuthError);
    expect(fake.puts).toHaveLength(0);
  });
});

describe("appendLedgerTransaction", () => {
  let fake: FakeGitHub;

  beforeEach(() => {
    fake = new FakeGitHub();
    fake.putDirect("ledger.beancount", sampleLedger());
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("добавляет проводку в конец файла с sha из GET и понятным сообщением коммита", async () => {
    const draft = coffeeDraft();
    const result = await appendLedgerTransaction(fake.client, draft, {
      sleepImpl: sleepNoop,
      retryDelayMs: 1,
    });

    expect(fake.gets).toHaveLength(1);
    expect(fake.puts).toHaveLength(1);
    const put = fake.puts[0];
    expect(put?.body?.sha).toBe("content-sha-1");
    expect(put?.body?.message).toBe("feat(ledger): add expense 220.00 RUB — ИТМО");
    expect(result.transaction).toBe(formatBeancountTransaction(draft));
    expect(result.attempts).toBe(1);
    expect(result.commitSha).toMatch(/^commit-sha-/);

    const stored = fake.files.get("ledger.beancount")?.content ?? "";
    expect(stored).toBe(appendTransactionToLedger(sampleLedger(), draft));
    const transactions = parseTransactions(stored);
    expect(transactions).toHaveLength(2);
    expect(transactions[1]).toMatchObject({
      date: "2026-12-25",
      payee: "ИТМО",
      narration: "Кофе",
      postings: [
        { account: "Expenses:Cafe", amount: 220, currency: "RUB" },
        { account: "Assets:Bank:Main", amount: null, currency: null },
      ],
    });
    expect(result.content).toBe(stored);
    expect(result.contentSha).toBe(fake.files.get("ledger.beancount")?.sha);
  });

  it("доход формирует target с минусом и balance-проводку source без суммы", async () => {
    const draft = coffeeDraft({
      type: "income",
      payee: "ИТМО",
      narration: "Стипендия",
      amount: 4500,
      source_account: "Assets:Bank:Main",
      target_account: "Income:Scholarship",
    });
    const result = await appendLedgerTransaction(fake.client, draft, { sleepImpl: sleepNoop });
    expect(result.transaction).toBe(
      ['2026-12-25 * "ИТМО" "Стипендия"', "  Income:Scholarship    -4500.00 RUB", "  Assets:Bank:Main"].join("\n"),
    );
    expect(result.content).toContain("Income:Scholarship    -4500.00 RUB");
  });

  it("при конфликте sha (409) перечитывает файл и добавляет проводку поверх чужого коммита без дублей", async () => {
    const draft = coffeeDraft();
    const concurrent = coffeeDraft({
      payee: "ВкусВилл",
      narration: "Продукты",
      amount: 500,
      target_account: "Expenses:Groceries",
    });
    let injected = false;
    fake.beforePut = (path, body) => {
      if (path === "ledger.beancount" && !injected) {
        injected = true;
        // Другой обработчик успел записать свою операцию между нашим GET и PUT.
        const current = fake.files.get(path)?.content ?? "";
        fake.putDirect(path, appendTransactionToLedger(current, concurrent));
        return new Response('{"message":"ledger.beancount does not match sha"}', { status: 409 });
      }
      expect(typeof body.sha).toBe("string");
      return null;
    };

    const result = await appendLedgerTransaction(fake.client, draft, {
      sleepImpl: sleepNoop,
      retryDelayMs: 1,
    });

    expect(result.attempts).toBe(2);
    expect(fake.gets).toHaveLength(2);
    expect(fake.puts).toHaveLength(2);
    // Первая попытка использовала устаревший sha, вторая — sha конкурентной записи.
    expect(fake.puts[0]?.body?.sha).toBe("content-sha-1");
    expect(fake.puts[1]?.body?.sha).toBe("content-sha-2");

    const stored = fake.files.get("ledger.beancount")?.content ?? "";
    const transactions = parseTransactions(stored);
    expect(transactions).toHaveLength(3);
    expect(transactions.map((transaction) => transaction.payee)).toEqual(["ИТМО", "ВкусВилл", "ИТМО"]);
    expect(stored.split('"ИТМО" "Кофе"').length - 1).toBe(1); // новая проводка записана ровно один раз
    expect(stored.split('"Продукты"').length - 1).toBe(1);
  });

  it("после исчерпания попыток при конфликте выбрасывает GitHubConflictError и не дублирует проводку", async () => {
    fake.beforePut = () => new Response('{"message":"sha does not match"}', { status: 409 });
    await expect(
      appendLedgerTransaction(fake.client, coffeeDraft(), {
        maxAttempts: 3,
        retryDelayMs: 1,
        sleepImpl: sleepNoop,
      }),
    ).rejects.toBeInstanceOf(GitHubConflictError);
    expect(fake.gets).toHaveLength(3);
    expect(fake.puts).toHaveLength(3);
    expect(parseTransactions(fake.files.get("ledger.beancount")?.content ?? "")).toHaveLength(1);
  });

  it("отклоняет проводку, если счёт пропал из open-директив актуального ledger, и ничего не пишет", async () => {
    const draft = coffeeDraft({ target_account: "Expenses:Unknown" });
    await expect(
      appendLedgerTransaction(fake.client, draft, { sleepImpl: sleepNoop, retryDelayMs: 1 }),
    ).rejects.toMatchObject({ name: "GitHubError", kind: "validation" });
    expect(fake.puts).toHaveLength(0);
    expect(fake.files.get("ledger.beancount")?.content).toBe(sampleLedger());
  });

  it("создаёт ledger из STARTER_LEDGER без sha, если файла нет", async () => {
    fake.files.clear();
    const result = await appendLedgerTransaction(fake.client, coffeeDraft(), { sleepImpl: sleepNoop });
    expect(fake.puts[0]?.body).not.toHaveProperty("sha");
    const stored = fake.files.get("ledger.beancount")?.content ?? "";
    expect(stored).toContain("2026-12-25 * \"ИТМО\" \"Кофе\"");
    expect(parseTransactions(stored)).toHaveLength(1);
    expect(result.attempts).toBe(1);
  });

  it("при ошибке PUT 422 без признаков конфликта не ретраит", async () => {
    fake.beforePut = () => new Response('{"message":"Validation Failed: invalid request"}', { status: 422 });
    await expect(
      appendLedgerTransaction(fake.client, coffeeDraft(), { sleepImpl: sleepNoop, retryDelayMs: 1 }),
    ).rejects.toMatchObject({ kind: "api", status: 422 });
    expect(fake.puts).toHaveLength(1);
  });
});

describe("Исправление и удаление транзакций в GitHub", () => {
  let fake: FakeGitHub;

  beforeEach(() => {
    fake = new FakeGitHub();
    fake.putDirect("ledger.beancount", sampleLedger());
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function ledgerId(): string {
    const id = parseTransactionBlocks(fake.files.get("ledger.beancount")?.content ?? "")[0]?.id;
    if (!id) throw new Error("В ledger нет транзакции");
    return id;
  }

  it("editLedgerTransaction применяет правку, коммитит с сообщением и возвращает before/after/новый id", async () => {
    const id = ledgerId();
    const result = await editLedgerTransaction(
      fake.client,
      id,
      (content, txId) => changeTransactionAmount(content, txId, 350),
      {
        commitMessage: (after) => `fix(ledger): edit amount — ${after.date} ${after.payee}`,
        sleepImpl: sleepNoop,
        retryDelayMs: 1,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fake.gets).toHaveLength(1);
    expect(fake.puts).toHaveLength(1);
    const put = fake.puts[0];
    expect(put?.body?.sha).toBe("content-sha-1");
    expect(put?.body?.message).toBe("fix(ledger): edit amount — 2026-12-05 ИТМО");
    expect(result.before.raw).toContain("Expenses:Cafe    220.00 RUB");
    expect(result.after.raw).toContain("Expenses:Cafe    350.00 RUB");
    expect(result.id).toBe(transactionBlockId(result.after.raw));
    expect(result.id).not.toBe(id);
    expect(result.attempts).toBe(1);
    expect(result.commitSha).toMatch(/^commit-sha-/);
    expect(result.content).toBe(fake.files.get("ledger.beancount")?.content);
    expect(result.contentSha).toBe(fake.files.get("ledger.beancount")?.sha);
    expect(parseTransactions(result.content)).toHaveLength(1);
    expect(result.content).not.toContain("Expenses:Cafe    220.00 RUB");
    expect(result.content).toContain("Expenses:Cafe    350.00 RUB");
  });

  it("editLedgerTransaction возвращает not_found/invalid без PUT и не трогает ledger", async () => {
    const ledger = sampleLedger();
    const id = ledgerId();

    const stale = await editLedgerTransaction(
      fake.client,
      "0000000000000000",
      (content, txId) => changeTransactionAmount(content, txId, 300),
      { commitMessage: () => "fix(ledger): edit amount", sleepImpl: sleepNoop },
    );
    expect(stale).toMatchObject({ ok: false, reason: "not_found" });
    if (!stale.ok) expect(stale.error).toContain("не найдена");

    // Та же сумма: mutate возвращает invalid, PUT не выполняется.
    const invalid = await editLedgerTransaction(
      fake.client,
      id,
      (content, txId) => changeTransactionAmount(content, txId, 220),
      { commitMessage: () => "fix(ledger): edit amount", sleepImpl: sleepNoop },
    );
    expect(invalid).toMatchObject({ ok: false, reason: "invalid" });
    if (!invalid.ok) expect(invalid.error).toContain("220.00");

    expect(fake.puts).toHaveLength(0);
    expect(fake.files.get("ledger.beancount")?.content).toBe(ledger);

    // Если файла ledger нет — not_found без PUT.
    fake.files.clear();
    const missing = await editLedgerTransaction(
      fake.client,
      id,
      (content, txId) => changeTransactionAmount(content, txId, 300),
      { commitMessage: () => "fix(ledger): edit amount", sleepImpl: sleepNoop },
    );
    expect(missing).toMatchObject({ ok: false, reason: "not_found" });
    expect(fake.puts).toHaveLength(0);
  });

  it("editLedgerTransaction при конфликте 409 перечитывает ledger и применяет правку поверх чужого коммита", async () => {
    const id = ledgerId();
    const concurrent = coffeeDraft({
      payee: "ВкусВилл",
      narration: "Продукты",
      amount: 500,
      target_account: "Expenses:Groceries",
    });
    let injected = false;
    fake.beforePut = (path, body) => {
      if (path === "ledger.beancount" && !injected) {
        injected = true;
        const current = fake.files.get(path)?.content ?? "";
        fake.putDirect(path, appendTransactionToLedger(current, concurrent));
        return new Response('{"message":"ledger.beancount does not match sha"}', { status: 409 });
      }
      expect(typeof body.sha).toBe("string");
      return null;
    };

    const result = await editLedgerTransaction(
      fake.client,
      id,
      (content, txId) => changeTransactionAmount(content, txId, 350),
      {
        commitMessage: (after) => `fix(ledger): edit amount — ${after.date} ${after.payee}`,
        sleepImpl: sleepNoop,
        retryDelayMs: 1,
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attempts).toBe(2);
    expect(fake.gets).toHaveLength(2);
    expect(fake.puts).toHaveLength(2);
    expect(fake.puts[0]?.body?.sha).toBe("content-sha-1");
    expect(fake.puts[1]?.body?.sha).toBe("content-sha-2");

    const stored = fake.files.get("ledger.beancount")?.content ?? "";
    const transactions = parseTransactions(stored);
    expect(transactions).toHaveLength(2);
    expect(transactions.map((transaction) => transaction.payee)).toEqual(["ИТМО", "ВкусВилл"]);
    expect(stored).toContain("Expenses:Cafe    350.00 RUB");
    expect(stored).not.toContain("Expenses:Cafe    220.00 RUB");
    expect(stored.split('"ВкусВилл" "Продукты"').length - 1).toBe(1);
    expect(stored).toBe(result.content);
  });

  it("editLedgerTransaction после исчерпания попыток конфликта выбрасывает GitHubConflictError", async () => {
    fake.beforePut = () => new Response('{"message":"sha does not match"}', { status: 409 });
    await expect(
      editLedgerTransaction(
        fake.client,
        ledgerId(),
        (content, txId) => changeTransactionAmount(content, txId, 350),
        { commitMessage: () => "fix(ledger): edit amount", maxAttempts: 3, retryDelayMs: 1, sleepImpl: sleepNoop },
      ),
    ).rejects.toBeInstanceOf(GitHubConflictError);
    expect(fake.gets).toHaveLength(3);
    expect(fake.puts).toHaveLength(3);
    expect(parseTransactions(fake.files.get("ledger.beancount")?.content ?? "")).toHaveLength(1);
  });

  it("editLedgerTransaction пробрасывает ошибку авторизации GitHub (401) без PUT", async () => {
    fake.fetch.mockImplementation(async () => new Response('{"message":"Bad credentials"}', { status: 401 }));
    const badClient = new GitHubClient(
      { ...CONFIG, token: "wrong-token" },
      { fetchImpl: fake.fetch as unknown as typeof fetch },
    );
    await expect(
      editLedgerTransaction(
        badClient,
        ledgerId(),
        (content, txId) => changeTransactionAmount(content, txId, 350),
        { commitMessage: () => "fix(ledger): edit amount", sleepImpl: sleepNoop },
      ),
    ).rejects.toBeInstanceOf(GitHubAuthError);
    expect(fake.puts).toHaveLength(0);
    expect(parseTransactions(fake.files.get("ledger.beancount")?.content ?? "")).toHaveLength(1);
  });

  it("deleteLedgerTransaction удаляет операцию, коммитит delete и возвращает removed/commit", async () => {
    const ledger = sampleLedger();
    const id = ledgerId();
    const original = parseTransactionBlocks(ledger)[0]?.transaction.raw;

    const result = await deleteLedgerTransaction(fake.client, id, {
      sleepImpl: sleepNoop,
      retryDelayMs: 1,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fake.gets).toHaveLength(1);
    expect(fake.puts).toHaveLength(1);
    expect(fake.puts[0]?.body?.sha).toBe("content-sha-1");
    expect(fake.puts[0]?.body?.message).toBe("fix(ledger): delete 2026-12-05 — ИТМО");
    expect(result.removed.raw).toBe(original);
    expect(result.removedId).toBe(id);
    expect(result.commitSha).toMatch(/^commit-sha-/);
    expect(result.contentSha).toBe(fake.files.get("ledger.beancount")?.sha);
    expect(result.content).toBe(fake.files.get("ledger.beancount")?.content);
    expect(parseTransactions(result.content)).toHaveLength(0);
    expect(result.content).not.toContain("Кофе в кампусе");
    expect(result.content).toContain("open Expenses:Cafe RUB");
  });

  it("deleteLedgerTransaction по старому id и без файла возвращает not_found без PUT", async () => {
    const id = ledgerId();
    const first = await deleteLedgerTransaction(fake.client, id, { sleepImpl: sleepNoop });
    expect(first.ok).toBe(true);

    const second = await deleteLedgerTransaction(fake.client, id, { sleepImpl: sleepNoop });
    expect(second).toMatchObject({ ok: false, reason: "not_found" });
    if (!second.ok) expect(second.error).toContain("не найдена");
    expect(fake.puts).toHaveLength(1);
    expect(fake.gets).toHaveLength(2);

    fake.files.clear();
    const missing = await deleteLedgerTransaction(fake.client, id, { sleepImpl: sleepNoop });
    expect(missing).toMatchObject({ ok: false, reason: "not_found" });
    if (!missing.ok) expect(missing.error).toContain("не найден");
    expect(fake.puts).toHaveLength(1);
  });

  it("deleteLedgerTransaction при конфликте 409 сохраняет чужую запись и удаляет только свою операцию", async () => {
    const id = ledgerId();
    const concurrent = coffeeDraft({
      payee: "ВкусВилл",
      narration: "Продукты",
      amount: 500,
      target_account: "Expenses:Groceries",
    });
    let injected = false;
    fake.beforePut = (path) => {
      if (path === "ledger.beancount" && !injected) {
        injected = true;
        const current = fake.files.get(path)?.content ?? "";
        fake.putDirect(path, appendTransactionToLedger(current, concurrent));
        return new Response('{"message":"ledger.beancount does not match sha"}', { status: 409 });
      }
      return null;
    };

    const result = await deleteLedgerTransaction(fake.client, id, {
      sleepImpl: sleepNoop,
      retryDelayMs: 1,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attempts).toBe(2);
    expect(fake.gets).toHaveLength(2);
    expect(fake.puts).toHaveLength(2);
    expect(fake.puts[0]?.body?.sha).toBe("content-sha-1");
    expect(fake.puts[1]?.body?.sha).toBe("content-sha-2");

    const stored = fake.files.get("ledger.beancount")?.content ?? "";
    const transactions = parseTransactions(stored);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]?.payee).toBe("ВкусВилл");
    expect(stored).not.toContain("Кофе в кампусе");
    expect(stored).toContain("Expenses:Groceries    500.00 RUB");
    expect(result.content).toBe(stored);
  });

  it("deleteLedgerTransaction после исчерпания попыток конфликта выбрасывает GitHubConflictError", async () => {
    fake.beforePut = () => new Response('{"message":"sha does not match"}', { status: 409 });
    await expect(
      deleteLedgerTransaction(fake.client, ledgerId(), {
        maxAttempts: 3,
        retryDelayMs: 1,
        sleepImpl: sleepNoop,
      }),
    ).rejects.toBeInstanceOf(GitHubConflictError);
    expect(fake.gets).toHaveLength(3);
    expect(fake.puts).toHaveLength(3);
    expect(parseTransactions(fake.files.get("ledger.beancount")?.content ?? "")).toHaveLength(1);
  });

  it("deleteTransactionBlock из beancount и GitHub-обёртка согласованы по id", async () => {
    const ledger = sampleLedger();
    const id = ledgerId();
    const local = deleteTransactionBlock(ledger, id);
    expect(local.ok).toBe(true);
    const remote = await deleteLedgerTransaction(fake.client, id, { sleepImpl: sleepNoop });
    expect(remote.ok).toBe(true);
    if (local.ok && remote.ok) {
      expect(remote.content).toBe(local.ledger);
    }
  });
});

describe("Заявки подтверждения в GitHub", () => {
  let fake: FakeGitHub;

  beforeEach(() => {
    fake = new FakeGitHub();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("createPendingId создаёт 24 hex-символа и проходит валидацию", () => {
    for (let i = 0; i < 20; i += 1) {
      const id = createPendingId();
      expect(id).toMatch(/^[a-f0-9]{24}$/);
      expect(isValidPendingId(id)).toBe(true);
    }
    expect(isValidPendingId("ABCDEF0123456789abcdef01")).toBe(false);
    expect(isValidPendingId("../ledger")).toBe(false);
    expect(isValidPendingId("abc")).toBe(false);
    expect(() => pendingFilePath(".assistant", "../ledger")).toThrow(GitHubError);
    expect(pendingFilePath(".assistant", "0123456789abcdef01234567")).toBe(
      ".assistant/pending/0123456789abcdef01234567.json",
    );
  });

  it("создаёт, читает и обновляет заявку: pending → processing → confirmed", async () => {
    const client = fake.client;
    const draft = coffeeDraft({ type: "income", amount: 4500, target_account: "Income:Scholarship" });
    const record = createPendingRecord({
      id: createPendingId(),
      transaction: draft,
      telegramChatId: 42,
      ttlMinutes: 60,
      now: new Date("2026-12-25T10:00:00.000Z"),
    });
    expect(record).toMatchObject({
      version: 1,
      status: "pending",
      telegramChatId: 42,
      telegramMessageId: null,
      createdAt: "2026-12-25T10:00:00.000Z",
      expiresAt: "2026-12-25T11:00:00.000Z",
      transaction: draft,
    });

    const created = await createPendingRecordFile(client, record);
    expect(created.path).toBe(`.assistant/pending/${record.id}.json`);
    expect(fake.puts[0]?.body).not.toHaveProperty("sha");
    expect(fake.puts[0]?.body?.message).toBe(`chore(pending): create ${record.id}`);

    const found = await getPendingRecord(client, record.id);
    expect(found).not.toBeNull();
    expect(found?.sha).toBe(created.sha);
    expect(found?.record).toEqual(record);

    const claimed = await savePendingRecord(
      client,
      { ...found!.record, status: "processing" },
      found!.sha,
      `chore(pending): claim ${record.id}`,
    );
    expect(claimed.sha).not.toBe(found!.sha);
    expect(fake.puts[1]?.body?.sha).toBe(found!.sha);
    const processing = await getPendingRecord(client, record.id);
    expect(processing?.record.status).toBe("processing");
    expect(processing?.record.updatedAt).not.toBe(record.updatedAt);

    // Повторное использование старого sha (гонка двух обработчиков) отклоняется.
    await expect(
      savePendingRecord(client, { ...found!.record, status: "cancelled" }, found!.sha, "cancel stale"),
    ).rejects.toBeInstanceOf(GitHubConflictError);
    expect((await getPendingRecord(client, record.id))?.record.status).toBe("processing");

    const confirmed = await savePendingRecord(
      client,
      { ...processing!.record, status: "confirmed" },
      processing!.sha,
      `chore(pending): confirm ${record.id}`,
    );
    expect(confirmed.sha).toBe(fake.files.get(created.path)?.sha);
    expect((await getPendingRecord(client, record.id))?.record.status).toBe("confirmed");
  });

  it("getPendingRecord возвращает null для некорректного id и несуществующей заявки", async () => {
    await expect(getPendingRecord(fake.client, "../ledger")).resolves.toBeNull();
    await expect(getPendingRecord(fake.client, "aaaaaaaaaaaaaaaaaaaaaaaa")).resolves.toBeNull();
    expect(fake.requests).toHaveLength(1); // для невалидного id запрос не делался
  });

  it("getPendingRecord обнаруживает повреждённый JSON и неполную схему", async () => {
    const client = fake.client;
    const id = "bbbbbbbbbbbbbbbbbbbbbbbb";
    const path = `.assistant/pending/${id}.json`;

    fake.putDirect(path, "{not json");
    await expect(getPendingRecord(client, id)).rejects.toMatchObject({ kind: "corrupt" });

    fake.putDirect(path, JSON.stringify({ version: 99, id, status: "pending" }));
    await expect(getPendingRecord(client, id)).rejects.toMatchObject({ kind: "corrupt" });

    fake.putDirect(path, JSON.stringify({ version: 1, id, status: "weird" }));
    await expect(getPendingRecord(client, id)).rejects.toMatchObject({ kind: "corrupt" });
  });

  it("не перезаписывает ledger при работе с заявками: PUT идёт только в .assistant/pending", async () => {
    const client = fake.client;
    fake.putDirect("ledger.beancount", sampleLedger());
    const record = createPendingRecord({
      id: createPendingId(),
      transaction: coffeeDraft(),
      telegramChatId: 42,
      ttlMinutes: 60,
    });
    await createPendingRecordFile(client, record);
    const found = await getPendingRecord(client, record.id);
    await savePendingRecord(
      client,
      { ...found!.record, status: "cancelled" },
      found!.sha,
      `chore(pending): cancel ${record.id}`,
    );
    for (const put of fake.puts) {
      expect(put.url).toContain("/.assistant/pending/");
      expect(put.url).not.toContain("ledger.beancount");
    }
    expect(fake.files.get("ledger.beancount")?.content).toBe(sampleLedger());
  });
});
