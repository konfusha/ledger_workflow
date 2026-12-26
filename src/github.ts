/**
 * Работа с GitHub REST API (Contents API):
 *  - чтение ledger.beancount и .assistant/pending/*.json;
 *  - атомарное обновление через PUT с sha и повторами при конфликте (409/422);
 *  - первичное создание ledger из STARTER_LEDGER, если файла ещё нет;
 *  - журнал заявок подтверждения для идемпотентной обработки callback-кнопок.
 */
import {
  appendTransactionToLedger,
  deleteTransactionBlock,
  formatBeancountTransaction,
  parseOpenAccounts,
  type TransactionEditResult,
} from "./beancount";
import {
  ConfigError,
  DEFAULT_GITHUB_API_URL,
  DEFAULT_GITHUB_BRANCH,
  DEFAULT_LEDGER_PATH,
  DEFAULT_PENDING_DIR,
  MAX_LEDGER_BYTES,
  STARTER_LEDGER,
  requireEnv,
  type Env,
} from "./config";
import { logEvent } from "./logger";
import type { ParsedTransaction, TransactionDraft } from "./types";
import {
  base64DecodeUtf8,
  base64EncodeUtf8,
  isPlainObject,
  randomHex,
  sanitizeSingleLine,
  sleep,
} from "./utils";

export interface GitHubConfig {
  token: string;
  owner: string;
  repo: string;
  branch: string;
  ledgerPath: string;
  pendingDir: string;
  apiBaseUrl: string;
}

export function getGitHubConfig(env: Env): GitHubConfig {
  const branch = env.GITHUB_BRANCH?.trim() || DEFAULT_GITHUB_BRANCH;
  const ledgerPath = (env.GITHUB_LEDGER_PATH?.trim() || DEFAULT_LEDGER_PATH).replace(/^\/+/, "");
  const pendingDir = (env.GITHUB_PENDING_DIR?.trim() || DEFAULT_PENDING_DIR).replace(/^\/+|\/+$/g, "");
  if (!ledgerPath) throw new ConfigError("GITHUB_LEDGER_PATH не может быть пустым.");
  return {
    token: requireEnv(env, "GITHUB_TOKEN"),
    owner: requireEnv(env, "GITHUB_OWNER"),
    repo: requireEnv(env, "GITHUB_REPO"),
    branch,
    ledgerPath,
    pendingDir: pendingDir || DEFAULT_PENDING_DIR,
    apiBaseUrl: DEFAULT_GITHUB_API_URL,
  };
}

export class GitHubError extends Error {
  readonly status?: number;
  readonly kind: "api" | "conflict" | "auth" | "too_large" | "validation" | "corrupt";

  constructor(message: string, kind: GitHubError["kind"] = "api", status?: number) {
    super(message);
    this.name = "GitHubError";
    this.kind = kind;
    this.status = status;
  }
}

export class GitHubConflictError extends GitHubError {
  constructor(message = "Файл был изменён параллельно (конфликт sha).") {
    super(message, "conflict", 409);
    this.name = "GitHubConflictError";
  }
}

export class GitHubAuthError extends GitHubError {
  constructor(status: number, message: string) {
    super(message, "auth", status);
    this.name = "GitHubAuthError";
  }
}

export interface GitHubFile {
  path: string;
  sha: string;
  content: string;
  size: number;
}

export interface GitHubPutInput {
  path: string;
  content: string;
  message: string;
  sha?: string;
}

export interface GitHubPutResult {
  contentSha: string;
  commitSha: string;
}

export interface GitHubClientOptions {
  fetchImpl?: typeof fetch;
}

interface GitHubContentsResponse {
  type?: string;
  sha?: string;
  size?: number;
  content?: string;
  encoding?: string;
}

function encodePath(path: string): string {
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function parseGitHubMessage(rawText: string): string {
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (isPlainObject(parsed) && typeof parsed.message === "string") {
      return parsed.message.slice(0, 300);
    }
  } catch {
    // не JSON
  }
  return rawText.replace(/\s+/g, " ").trim().slice(0, 300);
}

function isShaConflict(status: number, text: string): boolean {
  if (status === 409) return true;
  return status === 422 && /sha|already exists|does not match/i.test(text);
}

export class GitHubClient {
  readonly config: GitHubConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GitHubConfig, options: GitHubClientOptions = {}) {
    this.config = config;
    // Не вызывать fetch как метод: в Workers это даёт "Illegal invocation".
    const fetchImpl = options.fetchImpl ?? fetch;
    this.fetchImpl = (input, init) => fetchImpl(input, init);
  }

  private headers(hasBody = false): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "beancount-ai-assistant/1.0",
    };
    if (hasBody) headers["Content-Type"] = "application/json";
    return headers;
  }

  private contentsUrl(path: string): string {
    const owner = encodeURIComponent(this.config.owner);
    const repo = encodeURIComponent(this.config.repo);
    return `${this.config.apiBaseUrl}/repos/${owner}/${repo}/contents/${encodePath(path)}`;
  }

  commitUrl(commitSha: string): string {
    return `https://github.com/${encodeURIComponent(this.config.owner)}/${encodeURIComponent(this.config.repo)}/commit/${encodeURIComponent(commitSha)}`;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      throw new GitHubError(
        `Сетевая ошибка GitHub API: ${error instanceof Error ? error.message : String(error)}`,
        "api",
      );
    }
  }

  private async throwForResponse(response: Response, operation: string): Promise<never> {
    let text = "";
    try {
      text = await response.text();
    } catch {
      // тело может отсутствовать
    }
    const detail = parseGitHubMessage(text);
    if (response.status === 401 || response.status === 403) {
      throw new GitHubAuthError(
        response.status,
        `GitHub отклонил авторизацию (${operation}, HTTP ${response.status}): ${detail}`,
      );
    }
    if (isShaConflict(response.status, text)) {
      throw new GitHubConflictError(`GitHub: конфликт версий файла (${operation}): ${detail}`);
    }
    throw new GitHubError(`GitHub API: ошибка ${operation} (HTTP ${response.status}): ${detail}`, "api", response.status);
  }

  /** GET содержимого файла. Возвращает null, если файл не найден (HTTP 404). */
  async getFile(path: string): Promise<GitHubFile | null> {
    const url = `${this.contentsUrl(path)}?ref=${encodeURIComponent(this.config.branch)}`;
    const response = await this.request(url, { method: "GET", headers: this.headers() });
    if (response.status === 404) return null;
    if (!response.ok) await this.throwForResponse(response, `GET ${path}`);

    let data: GitHubContentsResponse;
    try {
      data = (await response.json()) as GitHubContentsResponse;
    } catch {
      throw new GitHubError(`GitHub вернул некорректный JSON для ${path}.`, "api");
    }
    if (Array.isArray(data) || data.type !== "file" || typeof data.sha !== "string") {
      throw new GitHubError(`Путь ${path} не является файлом в GitHub.`, "api");
    }
    const size = typeof data.size === "number" ? data.size : 0;
    if (size > MAX_LEDGER_BYTES) {
      throw new GitHubError(
        `Файл ${path} слишком большой (${size} байт; лимит ${MAX_LEDGER_BYTES}).`,
        "too_large",
      );
    }
    if (data.encoding !== "base64" || typeof data.content !== "string") {
      // Для файлов >1 МБ GitHub отдаёт пустой content; сюда попадают только аномалии.
      if (size === 0) {
        return { path, sha: data.sha, content: "", size: 0 };
      }
      throw new GitHubError(
        `GitHub не вернул base64-содержимое ${path} (encoding=${String(data.encoding)}).`,
        "too_large",
      );
    }
    return {
      path,
      sha: data.sha,
      content: base64DecodeUtf8(data.content),
      size,
    };
  }

  /**
   * PUT содержимого файла (create или update).
   * Для обновления обязательно передавайте sha, полученный из GET, — иначе GitHub
   * не допустит перезапись, а клиент выбросит GitHubConflictError.
   */
  async putFile(input: GitHubPutInput): Promise<GitHubPutResult> {
    const contentBytes = new TextEncoder().encode(input.content).length;
    if (contentBytes > MAX_LEDGER_BYTES) {
      throw new GitHubError(`Содержимое ${input.path} превышает лимит ${MAX_LEDGER_BYTES} байт.`, "too_large");
    }
    const body: Record<string, string> = {
      message: sanitizeSingleLine(input.message, 250) || `update ${input.path}`,
      content: base64EncodeUtf8(input.content),
      branch: this.config.branch,
    };
    if (input.sha) body.sha = input.sha;

    const response = await this.request(this.contentsUrl(input.path), {
      method: "PUT",
      headers: this.headers(true),
      body: JSON.stringify(body),
    });
    if (!response.ok) await this.throwForResponse(response, `PUT ${input.path}`);

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new GitHubError("GitHub вернул некорректный JSON при обновлении файла.", "api");
    }
    const contentSha =
      isPlainObject(data) && isPlainObject(data.content) && typeof data.content.sha === "string"
        ? data.content.sha
        : "";
    const commitSha =
      isPlainObject(data) && isPlainObject(data.commit) && typeof data.commit.sha === "string"
        ? data.commit.sha
        : "";
    if (!contentSha || !commitSha) {
      throw new GitHubError("GitHub не вернул sha содержимого или коммита.", "api");
    }
    return { contentSha, commitSha };
  }
}

// ---------------------------------------------------------------------------
// Ledger: чтение, инициализация, атомарное добавление
// ---------------------------------------------------------------------------

function delayMs(attempt: number, base: number): number {
  const exponential = base * 2 ** (attempt - 1);
  return exponential + Math.floor(Math.random() * base);
}

/** Читает ledger; если файла нет — создаёт стартовый ledger (только open-директивы). */
export async function readLedgerOrInitialize(
  client: GitHubClient,
  options: { maxAttempts?: number; retryDelayMs?: number; sleepImpl?: (ms: number) => Promise<void> } = {},
): Promise<GitHubFile> {
  const maxAttempts = options.maxAttempts ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 200;
  const sleepImpl = options.sleepImpl ?? sleep;
  const path = client.config.ledgerPath;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const existing = await client.getFile(path);
    if (existing) return existing;
    try {
      const created = await client.putFile({
        path,
        content: STARTER_LEDGER,
        message: "chore(ledger): initialize ledger.beancount",
      });
      logEvent("github", "ledger_initialized", { path, commitSha: created.commitSha });
      return { path, sha: created.contentSha, content: STARTER_LEDGER, size: STARTER_LEDGER.length };
    } catch (error) {
      if (error instanceof GitHubConflictError && attempt < maxAttempts) {
        await sleepImpl(delayMs(attempt, retryDelayMs));
        continue;
      }
      throw error;
    }
  }
  throw new GitHubConflictError("Не удалось инициализировать ledger.beancount из-за конкурентных изменений.");
}

export interface AppendLedgerOptions {
  maxAttempts?: number;
  retryDelayMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface AppendLedgerResult {
  transaction: string;
  content: string;
  commitSha: string;
  contentSha: string;
  attempts: number;
}

function commitMessageForDraft(draft: TransactionDraft): string {
  const payee = sanitizeSingleLine(draft.payee, 48);
  return `feat(ledger): add ${draft.type} ${draft.amount.toFixed(2)} ${draft.currency}${payee ? ` — ${payee}` : ""}`;
}

/**
 * Атомарно добавляет проводку: GET → append → PUT(sha).
 * При конфликте sha (файл изменился между GET и PUT) цикл повторяется:
 * свежий ledger читается заново, поэтому изменения не теряются и не дублируются.
 * Дублирование невозможно и при успешном PUT: повтор происходит только после
 * отклонённого GitHub'ом запроса.
 */
export async function appendLedgerTransaction(
  client: GitHubClient,
  draft: TransactionDraft,
  options: AppendLedgerOptions = {},
): Promise<AppendLedgerResult> {
  const maxAttempts = options.maxAttempts ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 200;
  const sleepImpl = options.sleepImpl ?? sleep;
  const path = client.config.ledgerPath;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const file = await client.getFile(path);
      const base = file ? file.content : STARTER_LEDGER;
      const openedAccounts = parseOpenAccounts(base);
      if (
        openedAccounts.length > 0 &&
        (!openedAccounts.includes(draft.source_account) || !openedAccounts.includes(draft.target_account))
      ) {
        throw new GitHubError(
          "Счёт операции отсутствует в актуальном ledger.beancount: файл изменился после проверки.",
          "validation",
        );
      }
      const updated = appendTransactionToLedger(base, draft);
      const result = await client.putFile({
        path,
        content: updated,
        message: commitMessageForDraft(draft),
        sha: file?.sha,
      });
      logEvent("github", "ledger_updated", {
        path,
        attempts: attempt,
        commitSha: result.commitSha,
        created: !file,
      });
      return {
        transaction: formatBeancountTransaction(draft),
        content: updated,
        commitSha: result.commitSha,
        contentSha: result.contentSha,
        attempts: attempt,
      };
    } catch (error) {
      lastError = error;
      if (error instanceof GitHubConflictError && attempt < maxAttempts) {
        logEvent("github", "ledger_conflict_retry", { attempt, maxAttempts }, "warn");
        await sleepImpl(delayMs(attempt, retryDelayMs));
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new GitHubError("Не удалось обновить ledger.beancount.");
}

// ---------------------------------------------------------------------------
// Исправление и удаление существующих операций (кнопки в Telegram)
// ---------------------------------------------------------------------------

export interface EditLedgerOptions extends AppendLedgerOptions {
  commitMessage: (after: ParsedTransaction) => string;
}

export type LedgerEditOutcome =
  | {
      ok: true;
      before: ParsedTransaction;
      after: ParsedTransaction;
      id: string;
      content: string;
      contentSha: string;
      commitSha: string;
      attempts: number;
    }
  | { ok: false; reason: "not_found" | "invalid"; error: string };

export type LedgerDeleteOutcome =
  | {
      ok: true;
      removed: ParsedTransaction;
      removedId: string;
      content: string;
      contentSha: string;
      commitSha: string;
      attempts: number;
    }
  | { ok: false; reason: "not_found" | "invalid"; error: string };

/**
 * Атомарно исправляет существующую транзакцию: GET → mutate → PUT(sha).
 * При конфликте sha цикл повторяется: свежий ledger читается заново, поэтому
 * правка применяется поверх чужих изменений. Если операции уже нет — not_found.
 */
export async function editLedgerTransaction(
  client: GitHubClient,
  id: string,
  mutate: (ledger: string, id: string) => TransactionEditResult,
  options: EditLedgerOptions,
): Promise<LedgerEditOutcome> {
  const maxAttempts = options.maxAttempts ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 200;
  const sleepImpl = options.sleepImpl ?? sleep;
  const path = client.config.ledgerPath;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const file = await client.getFile(path);
      if (!file) {
        return { ok: false, reason: "not_found", error: "Файл ledger.beancount не найден." };
      }
      const result = mutate(file.content, id);
      if (!result.ok) {
        return { ok: false, reason: result.reason, error: result.error };
      }
      const put = await client.putFile({
        path,
        content: result.ledger,
        message: options.commitMessage(result.after),
        sha: file.sha,
      });
      logEvent("github", "ledger_transaction_edited", {
        path,
        attempts: attempt,
        commitSha: put.commitSha,
        transactionId: result.id.slice(0, 8),
      });
      return {
        ok: true,
        before: result.before,
        after: result.after,
        id: result.id,
        content: result.ledger,
        contentSha: put.contentSha,
        commitSha: put.commitSha,
        attempts: attempt,
      };
    } catch (error) {
      lastError = error;
      if (error instanceof GitHubConflictError && attempt < maxAttempts) {
        logEvent("github", "ledger_conflict_retry", { attempt, maxAttempts }, "warn");
        await sleepImpl(delayMs(attempt, retryDelayMs));
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new GitHubError("Не удалось обновить ledger.beancount.");
}

/** Атомарно удаляет транзакцию из ledger: GET → delete → PUT(sha) с повторами при конфликте. */
export async function deleteLedgerTransaction(
  client: GitHubClient,
  id: string,
  options: AppendLedgerOptions = {},
): Promise<LedgerDeleteOutcome> {
  const maxAttempts = options.maxAttempts ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 200;
  const sleepImpl = options.sleepImpl ?? sleep;
  const path = client.config.ledgerPath;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const file = await client.getFile(path);
      if (!file) {
        return { ok: false, reason: "not_found", error: "Файл ledger.beancount не найден." };
      }
      const result = deleteTransactionBlock(file.content, id);
      if (!result.ok) {
        return { ok: false, reason: result.reason, error: result.error };
      }
      const label = sanitizeSingleLine(result.removed.payee || result.removed.narration, 48);
      const message = `fix(ledger): delete ${result.removed.date}${label ? ` — ${label}` : ""}`;
      const put = await client.putFile({ path, content: result.ledger, message, sha: file.sha });
      logEvent("github", "ledger_transaction_deleted", {
        path,
        attempts: attempt,
        commitSha: put.commitSha,
        transactionId: id.slice(0, 8),
      });
      return {
        ok: true,
        removed: result.removed,
        removedId: result.removedId,
        content: result.ledger,
        contentSha: put.contentSha,
        commitSha: put.commitSha,
        attempts: attempt,
      };
    } catch (error) {
      lastError = error;
      if (error instanceof GitHubConflictError && attempt < maxAttempts) {
        logEvent("github", "ledger_conflict_retry", { attempt, maxAttempts }, "warn");
        await sleepImpl(delayMs(attempt, retryDelayMs));
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new GitHubError("Не удалось обновить ledger.beancount.");
}

// ---------------------------------------------------------------------------
// Заявки подтверждения (ветка 3) — хранятся в GitHub для идемпотентности
// ---------------------------------------------------------------------------

export type PendingStatus = "pending" | "processing" | "confirmed" | "cancelled" | "expired";

export interface PendingRecord {
  version: 1;
  id: string;
  status: PendingStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  telegramChatId: number;
  telegramMessageId: number | null;
  transaction: TransactionDraft;
}

export interface PendingFile {
  record: PendingRecord;
  sha: string;
}

const PENDING_ID_RE = /^[a-f0-9]{24}$/;
const PENDING_STATUSES: readonly PendingStatus[] = ["pending", "processing", "confirmed", "cancelled", "expired"];

export function createPendingId(): string {
  return randomHex(12);
}

export function isValidPendingId(id: string): boolean {
  return PENDING_ID_RE.test(id);
}

export function pendingFilePath(pendingDir: string, id: string): string {
  if (!PENDING_ID_RE.test(id)) throw new GitHubError("Некорректный идентификатор заявки.", "validation");
  return `${pendingDir}/pending/${id}.json`;
}

export function createPendingRecord(input: {
  id: string;
  transaction: TransactionDraft;
  telegramChatId: number;
  ttlMinutes: number;
  now?: Date;
}): PendingRecord {
  const now = input.now ?? new Date();
  const expires = new Date(now.getTime() + input.ttlMinutes * 60_000);
  return {
    version: 1,
    id: input.id,
    status: "pending",
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    telegramChatId: input.telegramChatId,
    telegramMessageId: null,
    transaction: input.transaction,
  };
}

export async function createPendingRecordFile(
  client: GitHubClient,
  record: PendingRecord,
): Promise<{ path: string; sha: string; commitSha: string }> {
  const path = pendingFilePath(client.config.pendingDir, record.id);
  const result = await client.putFile({
    path,
    content: `${JSON.stringify(record, null, 2)}\n`,
    message: `chore(pending): create ${record.id}`,
  });
  return { path, sha: result.contentSha, commitSha: result.commitSha };
}

function parsePendingRecord(raw: unknown): PendingRecord {
  if (!isPlainObject(raw)) throw new GitHubError("Файл заявки повреждён.", "corrupt");
  const tx = raw.transaction;
  const validTx =
    isPlainObject(tx) &&
    typeof tx.date === "string" &&
    typeof tx.payee === "string" &&
    typeof tx.narration === "string" &&
    (tx.type === "expense" || tx.type === "income" || tx.type === "transfer") &&
    typeof tx.amount === "number" &&
    Number.isFinite(tx.amount) &&
    typeof tx.currency === "string" &&
    typeof tx.source_account === "string" &&
    typeof tx.target_account === "string";
  if (
    raw.version !== 1 ||
    typeof raw.id !== "string" ||
    !PENDING_ID_RE.test(raw.id) ||
    !PENDING_STATUSES.includes(raw.status as PendingStatus) ||
    typeof raw.createdAt !== "string" ||
    typeof raw.updatedAt !== "string" ||
    typeof raw.expiresAt !== "string" ||
    typeof raw.telegramChatId !== "number" ||
    !validTx
  ) {
    throw new GitHubError("Файл заявки повреждён или имеет неизвестную версию.", "corrupt");
  }
  return raw as unknown as PendingRecord;
}

export async function getPendingRecord(client: GitHubClient, id: string): Promise<PendingFile | null> {
  if (!isValidPendingId(id)) return null;
  const file = await client.getFile(pendingFilePath(client.config.pendingDir, id));
  if (!file) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    throw new GitHubError("Файл заявки не является корректным JSON.", "corrupt");
  }
  return { record: parsePendingRecord(parsed), sha: file.sha };
}

export async function savePendingRecord(
  client: GitHubClient,
  record: PendingRecord,
  sha: string,
  message: string,
): Promise<{ sha: string; commitSha: string }> {
  const updated: PendingRecord = { ...record, updatedAt: new Date().toISOString() };
  const result = await client.putFile({
    path: pendingFilePath(client.config.pendingDir, record.id),
    content: `${JSON.stringify(updated, null, 2)}\n`,
    message,
    sha,
  });
  return { sha: result.contentSha, commitSha: result.commitSha };
}
