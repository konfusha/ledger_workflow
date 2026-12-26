/**
 * Детерминированная работа с Beancount:
 *  - разбор списка открытых счетов;
 *  - бизнес-валидация извлечения LLM;
 *  - генерация синтаксически корректной проводки;
 *  - разбор транзакций и статистики за месяц.
 *
 * LLM НИКОГДА не генерирует Beancount-синтаксис: модель возвращает только поля,
 * а строку проводки собирает этот модуль.
 */
import { ACCOUNT_HINTS, FALLBACK_ACCOUNTS, categoryLabel, incomeLabel } from "./config";
import type {
  Extraction,
  MonthlyCategory,
  MonthlyIncomeStats,
  MonthlyStats,
  ParsedPosting,
  ParsedTransaction,
  TransactionDraft,
  TransactionType,
  ValidationIssue,
  ValidationResult,
} from "./types";
import { formatMonthLabel, roundMoney, sanitizeSingleLine } from "./utils";

export const ACCOUNT_RE = /^[A-Z][A-Za-z0-9_-]*(?::[A-Z0-9][A-Za-z0-9_-]*)+$/;
export const CURRENCY_RE = /^[A-Z][A-Z0-9._'-]{0,11}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const OPEN_RE = /^(?:\d{4}-\d{2}-\d{2}\s+)?open\s+([A-Z][A-Za-z0-9_-]*(?::[A-Z0-9][A-Za-z0-9_-]*)+)\b/;
const TX_HEADER_RE = /^(\d{4}-\d{2}-\d{2})\s+(\*|!|txn)(?:\s+(.*))?$/;
const POSTING_RE = /^(?:[*!]\s+)?([A-Z][A-Za-z0-9_-]*(?::[A-Z0-9][A-Za-z0-9_-]*)+)(?:\s+(.*))?$/;
const AMOUNT_RE = /^([+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+))\s+([A-Z][A-Z0-9._'-]{0,11})\b/;

const MIN_TRANSACTION_DATE = "2000-01-01";
const MAX_AMOUNT = 1_000_000_000_000;

export function accountRoot(account: string): string {
  return account.split(":")[0] ?? "";
}

/** Извлекает уникальные счета из директив `open` (с датой или без). Комментарии игнорируются. */
export function parseOpenAccounts(ledger: string): string[] {
  const seen = new Set<string>();
  const accounts: string[] = [];
  for (const rawLine of ledger.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;
    const match = OPEN_RE.exec(line);
    if (!match?.[1]) continue;
    if (!seen.has(match[1])) {
      seen.add(match[1]);
      accounts.push(match[1]);
    }
  }
  return accounts;
}

/** Счета для промпта: из ledger, а при их отсутствии — fallback-список. */
export function resolveAccounts(ledger: string): { accounts: string[]; source: "ledger" | "fallback" } {
  const fromLedger = parseOpenAccounts(ledger);
  if (fromLedger.length > 0) return { accounts: fromLedger, source: "ledger" };
  return { accounts: [...FALLBACK_ACCOUNTS], source: "fallback" };
}

export function accountDescription(account: string): string {
  const hint = ACCOUNT_HINTS[account];
  if (hint) return `${account} — ${hint}`;
  const root = accountRoot(account);
  if (root === "Expenses") return `${account} — расходная категория`;
  if (root === "Income") return `${account} — статья доходов`;
  if (root === "Assets") return `${account} — собственный счёт (актив)`;
  return account;
}

export function isValidDateString(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [yearRaw, monthRaw, dayRaw] = value.split("-");
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function escapeBeancountString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function validateDraftShape(draft: TransactionDraft): void {
  if (!isValidDateString(draft.date)) throw new Error("Некорректная дата проводки.");
  if (!Number.isFinite(draft.amount) || draft.amount <= 0) throw new Error("Сумма проводки должна быть > 0.");
  if (!CURRENCY_RE.test(draft.currency)) throw new Error("Некорректный код валюты.");
  if (!ACCOUNT_RE.test(draft.source_account) || !ACCOUNT_RE.test(draft.target_account)) {
    throw new Error("Некорректное имя счёта Beancount.");
  }
  if (draft.type !== "expense" && draft.type !== "income" && draft.type !== "transfer") {
    throw new Error("Некорректный тип операции.");
  }
}

/**
 * Собирает валидную проводку Beancount из проверенного черновика.
 *
 * Формат: цель/источник и сумма. Для расхода и перевода счёт-получатель
 * (target) получает +amount, счёт-источник (source) — сумму неявно.
 * Для дохода target — это Income:*, поэтому он получает -amount, а Assets:*
 * (source) получает +amount неявно. Так сохраняется двойная запись Beancount.
 */
export function formatBeancountTransaction(draft: TransactionDraft): string {
  validateDraftShape(draft);
  const payee = sanitizeSingleLine(draft.payee, 120);
  const narration = sanitizeSingleLine(draft.narration, 160);
  if (!payee) throw new Error("Поле payee не может быть пустым.");
  if (!narration) throw new Error("Поле narration не может быть пустым.");
  const cents = Math.round(roundMoney(draft.amount) * 100);
  const amount = (cents / 100).toFixed(2);
  const targetAmount = draft.type === "income" ? `-${amount}` : amount;
  return [
    `${draft.date} * "${escapeBeancountString(payee)}" "${escapeBeancountString(narration)}"`,
    `  ${draft.target_account}    ${targetAmount} ${draft.currency}`,
    `  ${draft.source_account}`,
  ].join("\n");
}

/** Добавляет проводку в конец ledger, сохраняя пустую строку-разделитель. */
export function appendTransactionToLedger(ledger: string, draft: TransactionDraft): string {
  const transaction = formatBeancountTransaction(draft);
  const base = ledger.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  return base.length > 0 ? `${base}\n\n${transaction}\n` : `${transaction}\n`;
}

function parseQuotedStrings(rest: string): string[] {
  const values: string[] = [];
  let index = 0;
  while (index < rest.length) {
    const char = rest[index];
    if (char === undefined) break;
    if (char !== '"') {
      // Пропускаем теги (#tag), ссылки и флаги до следующей кавычки/пробела.
      index += 1;
      continue;
    }
    index += 1;
    let value = "";
    while (index < rest.length) {
      const current = rest[index];
      if (current === "\\") {
        const next = rest[index + 1];
        if (next !== undefined) value += next;
        index += 2;
        continue;
      }
      if (current === '"') {
        index += 1;
        break;
      }
      value += current ?? "";
      index += 1;
    }
    values.push(value);
  }
  return values;
}

function parsePostingLine(line: string): ParsedPosting | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(";")) return null;
  const accountMatch = POSTING_RE.exec(trimmed);
  if (!accountMatch?.[1]) return null;
  const rest = (accountMatch[2] ?? "").trim();
  const amountMatch = AMOUNT_RE.exec(rest);
  if (!amountMatch?.[1] || !amountMatch[2]) {
    return { account: accountMatch[1], amount: null, currency: null };
  }
  const amount = Number(amountMatch[1].replace(/,/g, ""));
  if (!Number.isFinite(amount)) {
    return { account: accountMatch[1], amount: null, currency: null };
  }
  return { account: accountMatch[1], amount, currency: amountMatch[2] };
}

// ---------------------------------------------------------------------------
// Блоки транзакций: разбор, стабильные id, правка и удаление
// ---------------------------------------------------------------------------

function normalizeLedgerText(ledger: string): string {
  return ledger.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** Стабильный 16-hex идентификатор блока транзакции (64-битный FNV-1a). */
export function transactionBlockId(rawBlock: string): string {
  const text = normalizeLedgerText(rawBlock).trim();
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

export interface TransactionBlock {
  id: string;
  startLine: number;
  endLine: number;
  transaction: ParsedTransaction;
}

function parseTransactionHeaderFields(
  line: string,
): { date: string; flag: string; payee: string; narration: string } | null {
  const header = TX_HEADER_RE.exec(line);
  if (!header?.[1] || !header[2]) return null;
  const strings = parseQuotedStrings(header[3] ?? "");
  let payee = "";
  let narration = "";
  if (strings.length >= 2) {
    payee = strings[0] ?? "";
    narration = strings[1] ?? "";
  } else if (strings.length === 1) {
    narration = strings[0] ?? "";
  }
  return { date: header[1], flag: header[2], payee, narration };
}

/** Разбирает ledger на транзакции: заголовок, проводки, исходный блок и диапазон строк. */
export function parseTransactionBlocks(ledger: string): TransactionBlock[] {
  const lines = normalizeLedgerText(ledger).split("\n");
  const blocks: TransactionBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim() || /^\s/.test(line) || line.startsWith(";")) {
      index += 1;
      continue;
    }
    const fields = parseTransactionHeaderFields(line);
    if (!fields) {
      index += 1;
      continue;
    }
    let next = index + 1;
    const postings: ParsedPosting[] = [];
    while (next < lines.length) {
      const candidate = lines[next] ?? "";
      if (!candidate.trim() || !/^\s/.test(candidate)) break;
      const posting = parsePostingLine(candidate);
      if (posting) postings.push(posting);
      next += 1;
    }
    const raw = lines.slice(index, next).join("\n").trimEnd();
    blocks.push({
      id: transactionBlockId(raw),
      startLine: index,
      endLine: next - 1,
      transaction: { ...fields, postings, raw },
    });
    index = next;
  }
  return blocks;
}

/** Разбирает транзакции ledger: заголовок, payee/narration, проводки и исходный блок. */
export function parseTransactions(ledger: string): ParsedTransaction[] {
  return parseTransactionBlocks(ledger).map((block) => block.transaction);
}

export type TransactionEditResult =
  | { ok: true; ledger: string; before: ParsedTransaction; after: ParsedTransaction; id: string }
  | { ok: false; reason: "not_found" | "invalid"; error: string };

export type TransactionDeleteResult =
  | { ok: true; ledger: string; removed: ParsedTransaction; removedId: string }
  | { ok: false; reason: "not_found" | "invalid"; error: string };

const TRANSACTION_NOT_FOUND = "Операция не найдена в актуальном ledger.beancount.";

/** Проводка, которую редактируют кнопки категории/суммы: категория расхода/дохода или первая с суммой. */
function targetPostingIndex(transaction: ParsedTransaction): number {
  if (transaction.postings.length === 0) return -1;
  const categoryIndex = transaction.postings.findIndex((posting) => {
    const root = accountRoot(posting.account);
    return root === "Expenses" || root === "Income";
  });
  if (categoryIndex !== -1) return categoryIndex;
  const withAmount = transaction.postings.findIndex((posting) => posting.amount !== null);
  return withAmount !== -1 ? withAmount : 0;
}

/**
 * Проводка для изменения суммы: целевая категория/статья, если сумма записана на ней,
 * иначе первая проводка с суммой (например, доход в формате, где сумма стоит на Assets:*, а Income:* без суммы).
 */
function amountPostingIndex(transaction: ParsedTransaction): number {
  const targetIndex = targetPostingIndex(transaction);
  if (targetIndex !== -1 && transaction.postings[targetIndex]?.amount !== null) return targetIndex;
  const withAmount = transaction.postings.findIndex((posting) => posting.amount !== null);
  return withAmount !== -1 ? withAmount : targetIndex;
}

function transactionHeaderLine(date: string, flag: string, payee: string, narration: string): string {
  return `${date} ${flag} "${escapeBeancountString(payee)}" "${escapeBeancountString(narration)}"`;
}

function rebuildBlockWithPosting(transaction: ParsedTransaction, postingIndex: number, newLine: string): string {
  const lines = normalizeLedgerText(transaction.raw).split("\n");
  let seen = 0;
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    if (!parsePostingLine(line)) continue;
    if (seen === postingIndex) {
      lines[lineIndex] = newLine;
      return lines.join("\n");
    }
    seen += 1;
  }
  return transaction.raw;
}

function signedAmountString(account: string, amount: number): string {
  const cents = Math.round(roundMoney(Math.abs(amount)) * 100);
  const negative = accountRoot(account) === "Income" || amount < 0;
  return `${negative ? "-" : ""}${(cents / 100).toFixed(2)}`;
}

function replaceLedgerBlock(
  ledger: string,
  block: TransactionBlock,
  newRaw: string | null,
): { ledger: string; after: ParsedTransaction | null } {
  const lines = normalizeLedgerText(ledger).split("\n");
  const replacement = newRaw === null ? [] : normalizeLedgerText(newRaw).trimEnd().split("\n");
  lines.splice(block.startLine, block.endLine - block.startLine + 1, ...replacement);
  let text = lines.join("\n");
  if (newRaw === null) {
    // После удаления между соседними операциями должна остаться одна пустая строка.
    text = text.replace(/\n{3,}/g, "\n\n");
  }
  const trimmed = text.replace(/\s+$/, "");
  const updated = trimmed.length > 0 ? `${trimmed}\n` : "";
  const after = newRaw === null ? null : (parseTransactions(newRaw)[0] ?? null);
  return { ledger: updated, after };
}

function runTransactionEdit(
  ledger: string,
  id: string,
  build: (transaction: ParsedTransaction) => { ok: true; raw: string } | { ok: false; error: string },
): TransactionEditResult {
  const block = parseTransactionBlocks(ledger).find((item) => item.id === id);
  if (!block) return { ok: false, reason: "not_found", error: TRANSACTION_NOT_FOUND };
  const built = build(block.transaction);
  if (!built.ok) return { ok: false, reason: "invalid", error: built.error };
  if (built.raw === block.transaction.raw) {
    return { ok: false, reason: "invalid", error: "Операция не изменилась." };
  }
  const replaced = replaceLedgerBlock(ledger, block, built.raw);
  if (!replaced.after) {
    return { ok: false, reason: "invalid", error: "Не удалось собрать обновлённую операцию." };
  }
  return {
    ok: true,
    ledger: replaced.ledger,
    before: block.transaction,
    after: replaced.after,
    id: transactionBlockId(replaced.after.raw),
  };
}

/** Меняет сумму целевой проводки (для дохода и возвратов знак сохраняется). */
export function changeTransactionAmount(ledger: string, id: string, amount: number): TransactionEditResult {
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, reason: "invalid", error: "Сумма должна быть числом больше нуля." };
  }
  const rounded = roundMoney(amount);
  if (rounded <= 0) return { ok: false, reason: "invalid", error: "Сумма должна быть больше нуля." };
  if (rounded > MAX_AMOUNT) return { ok: false, reason: "invalid", error: "Слишком большая сумма." };
  return runTransactionEdit(ledger, id, (transaction) => {
    const postingIndex = amountPostingIndex(transaction);
    const posting = transaction.postings[postingIndex];
    if (!posting) return { ok: false, error: "В операции не найдено проводки для изменения суммы." };
    if (posting.amount === null) return { ok: false, error: "В операции не найдено суммы для изменения." };
    if (roundMoney(Math.abs(posting.amount)) === rounded) {
      return { ok: false, error: `Сумма уже равна ${rounded.toFixed(2)}.` };
    }
    const currency = posting.currency ?? transaction.postings.find((item) => item.currency)?.currency;
    if (!currency) return { ok: false, error: "Не удалось определить валюту операции." };
    const negative = accountRoot(posting.account) === "Income" || posting.amount < 0;
    const line = `  ${posting.account}    ${negative ? "-" : ""}${rounded.toFixed(2)} ${currency}`;
    return { ok: true, raw: rebuildBlockWithPosting(transaction, postingIndex, line) };
  });
}

/** Меняет счёт целевой проводки (категорию расхода, статью дохода или счёт перевода). */
export function changeTransactionCategory(ledger: string, id: string, newAccount: string): TransactionEditResult {
  const account = newAccount.trim();
  return runTransactionEdit(ledger, id, (transaction) => {
    const postingIndex = targetPostingIndex(transaction);
    const posting = transaction.postings[postingIndex];
    if (!posting) return { ok: false, error: "В операции не найдено проводки для изменения категории." };
    if (!ACCOUNT_RE.test(account)) return { ok: false, error: `Некорректное имя счёта «${account}».` };
    const currentRoot = accountRoot(posting.account);
    if (accountRoot(account) !== currentRoot) {
      return {
        ok: false,
        error: `Счёт должен быть из раздела ${currentRoot}:… (сейчас указан ${posting.account}).`,
      };
    }
    if (account === posting.account) {
      return { ok: false, error: "Эта категория уже выбрана у операции." };
    }
    if (transaction.postings.some((item, index) => index !== postingIndex && item.account === account)) {
      return { ok: false, error: `Счёт ${account} уже используется в этой операции.` };
    }
    const opened = parseOpenAccounts(ledger);
    const whitelist: readonly string[] = opened.length > 0 ? opened : FALLBACK_ACCOUNTS;
    if (!whitelist.includes(account)) {
      return { ok: false, error: `Счёт ${account} не объявлен директивой open в ledger.beancount.` };
    }
    if (posting.amount === null) {
      return { ok: true, raw: rebuildBlockWithPosting(transaction, postingIndex, `  ${account}`) };
    }
    const currency = posting.currency ?? transaction.postings.find((item) => item.currency)?.currency;
    if (!currency) return { ok: false, error: "Не удалось определить валюту операции." };
    const line = `  ${account}    ${signedAmountString(account, posting.amount)} ${currency}`;
    return { ok: true, raw: rebuildBlockWithPosting(transaction, postingIndex, line) };
  });
}

export interface TransactionDateOptions {
  /** Максимально допустимая дата (обычно «сегодня» в таймзоне пользователя). */
  maxDate?: string;
}

/** Меняет дату операции в заголовке транзакции. */
export function changeTransactionDate(
  ledger: string,
  id: string,
  date: string,
  options: TransactionDateOptions = {},
): TransactionEditResult {
  const value = date.trim();
  return runTransactionEdit(ledger, id, (transaction) => {
    if (!isValidDateString(value)) {
      return { ok: false, error: "Некорректная дата: ожидается реальная дата в формате ГГГГ-ММ-ДД." };
    }
    if (value < MIN_TRANSACTION_DATE) {
      return { ok: false, error: `Дата ${value} слишком ранняя для журнала.` };
    }
    if (options.maxDate && value > options.maxDate) {
      return { ok: false, error: `Дата операции не может быть позже сегодняшней (${options.maxDate}).` };
    }
    if (value === transaction.date) return { ok: false, error: "Дата не изменилась." };
    const lines = normalizeLedgerText(transaction.raw).split("\n");
    const firstLine = lines[0] ?? "";
    lines[0] = firstLine.replace(/^\d{4}-\d{2}-\d{2}/, value);
    return { ok: true, raw: lines.join("\n") };
  });
}

/** Меняет получателя (payee) в заголовке транзакции. */
export function changeTransactionPayee(ledger: string, id: string, payeeInput: string): TransactionEditResult {
  const payee = sanitizeSingleLine(payeeInput, 120);
  return runTransactionEdit(ledger, id, (transaction) => {
    if (!payee) return { ok: false, error: "Имя получателя не может быть пустым." };
    if (payee === transaction.payee) return { ok: false, error: "Получатель не изменился." };
    const lines = normalizeLedgerText(transaction.raw).split("\n");
    lines[0] = transactionHeaderLine(transaction.date, transaction.flag, payee, transaction.narration);
    return { ok: true, raw: lines.join("\n") };
  });
}

/** Меняет описание (narration) в заголовке транзакции. */
export function changeTransactionNarration(
  ledger: string,
  id: string,
  narrationInput: string,
): TransactionEditResult {
  const narration = sanitizeSingleLine(narrationInput, 160);
  return runTransactionEdit(ledger, id, (transaction) => {
    if (!narration) return { ok: false, error: "Описание операции не может быть пустым." };
    if (narration === transaction.narration) return { ok: false, error: "Описание не изменилось." };
    const lines = normalizeLedgerText(transaction.raw).split("\n");
    lines[0] = transactionHeaderLine(transaction.date, transaction.flag, transaction.payee, narration);
    return { ok: true, raw: lines.join("\n") };
  });
}

/** Удаляет блок транзакции из ledger, сохраняя остальные строки и разделители. */
export function deleteTransactionBlock(ledger: string, id: string): TransactionDeleteResult {
  const block = parseTransactionBlocks(ledger).find((item) => item.id === id);
  if (!block) return { ok: false, reason: "not_found", error: TRANSACTION_NOT_FOUND };
  const replaced = replaceLedgerBlock(ledger, block, null);
  return { ok: true, ledger: replaced.ledger, removed: block.transaction, removedId: id };
}

export interface CategoryCandidates {
  current: string;
  root: string;
  accounts: string[];
}

/** Счета того же раздела, что и целевая проводка, — для кнопок выбора категории. */
export function categoryCandidates(ledger: string, id: string): CategoryCandidates | null {
  const block = parseTransactionBlocks(ledger).find((item) => item.id === id);
  if (!block) return null;
  const postingIndex = targetPostingIndex(block.transaction);
  const target = block.transaction.postings[postingIndex];
  if (!target) return null;
  const root = accountRoot(target.account);
  if (!root) return null;
  const opened = parseOpenAccounts(ledger);
  const whitelist: readonly string[] = opened.length > 0 ? opened : FALLBACK_ACCOUNTS;
  const usedByOthers = new Set(
    block.transaction.postings
      .filter((_, index) => index !== postingIndex)
      .map((posting) => posting.account),
  );
  const accounts = whitelist.filter(
    (account) => accountRoot(account) === root && !usedByOthers.has(account),
  );
  return { current: target.account, root, accounts };
}

/** Разбирает сумму из ответа пользователя: «350», «1 250,50», «350 ₽», «350 руб.». */
export function parseAmountInput(input: string): number | null {
  if (typeof input !== "string") return null;
  let text = input.replace(/[\u00a0\u202f]/g, " ").trim();
  if (!text) return null;
  text = text
    .replace(/\s+/g, "")
    .replace(/(?:руб(?:лей|ля|ль)?\.?|р\.?|₽|rub)$/i, "");
  if (!/^(?:\d+(?:[.,]\d{1,2})?|[.,]\d{1,2})$/.test(text)) return null;
  const value = Number(text.replace(",", "."));
  if (!Number.isFinite(value) || value <= 0 || value > MAX_AMOUNT) return null;
  const rounded = roundMoney(value);
  return rounded > 0 && rounded <= MAX_AMOUNT ? rounded : null;
}

/** Разбирает дату из ответа пользователя: ГГГГ-ММ-ДД или ДД.ММ.ГГГГ. */
export function parseDateInput(input: string): string | null {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return isValidDateString(text) ? text : null;
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const iso = `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
  return isValidDateString(iso) ? iso : null;
}

/**
 * Агрегирует расходы за месяц по счетам Expenses:*.
 * Суммы считаются в копейках (целые числа), чтобы избежать ошибок float.
 * Возвраты (отрицательные суммы на Expenses:*) уменьшают итог категории.
 */
export function parseMonthlyStats(
  ledger: string,
  month: string,
  currency = "RUB",
): MonthlyStats {
  const transactions = parseTransactions(ledger);
  const totals = new Map<string, { cents: number; count: number }>();
  const expenseTransactionIndexes = new Set<number>();

  transactions.forEach((transaction, txIndex) => {
    if (!transaction.date.startsWith(`${month}-`)) return;
    let hasExpense = false;
    for (const posting of transaction.postings) {
      if (!posting.account.startsWith("Expenses:")) continue;
      if (posting.currency !== currency || posting.amount === null) continue;
      const current = totals.get(posting.account) ?? { cents: 0, count: 0 };
      current.cents += Math.round(posting.amount * 100);
      current.count += 1;
      totals.set(posting.account, current);
      hasExpense = true;
    }
    if (hasExpense) expenseTransactionIndexes.add(txIndex);
  });

  const categories: MonthlyCategory[] = [...totals.entries()]
    .map(([account, value]) => ({
      account,
      label: categoryLabel(account),
      total: value.cents / 100,
      count: value.count,
    }))
    .filter((item) => item.total !== 0)
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, "ru"));

  const totalCents = [...totals.values()].reduce((sum, item) => sum + item.cents, 0);

  return {
    month,
    currency,
    totalExpenses: totalCents / 100,
    transactionCount: expenseTransactionIndexes.size,
    categories,
  };
}

/**
 * Агрегирует доходы за месяц по счетам Income:*.
 *
 * Поддерживает оба формата проводок:
 *  - сумма указана на Income:* со знаком минус (так пишет бот): доход = -amount;
 *  - сумма указана на Assets:* (как в examples/sample_ledger.beancount), а Income:* без суммы:
 *    доход восстанавливается как сумма явных проводок той же валюты.
 * Возвраты/сторнирования уменьшают доход. Переводы, расходы и начальные остатки не учитываются.
 */
export function parseMonthlyIncomeStats(
  ledger: string,
  month: string,
  currency = "RUB",
): MonthlyIncomeStats {
  const transactions = parseTransactions(ledger);
  const totals = new Map<string, { cents: number; count: number }>();
  const incomeTransactionIndexes = new Set<number>();

  const addIncome = (account: string, cents: number): void => {
    const current = totals.get(account) ?? { cents: 0, count: 0 };
    current.cents += cents;
    current.count += 1;
    totals.set(account, current);
  };

  transactions.forEach((transaction, txIndex) => {
    if (!transaction.date.startsWith(`${month}-`)) return;
    const incomePostings = transaction.postings.filter((posting) =>
      posting.account.startsWith("Income:"),
    );
    if (incomePostings.length === 0) return;

    let matched = false;

    // Явные суммы на Income:*: кредит записан отрицательным, поэтому доход = -amount.
    for (const posting of incomePostings) {
      if (posting.amount === null || posting.currency !== currency) continue;
      addIncome(posting.account, -Math.round(posting.amount * 100));
      matched = true;
    }

    // Одна проводка Income:* без суммы: остаток восстанавливается из явных проводок
    // той же валюты (для сбалансированной транзакции это сумма явных сумм).
    const elidedIncome = incomePostings.filter((posting) => posting.amount === null);
    if (elidedIncome.length === 1) {
      const explicit = transaction.postings.filter(
        (posting) => posting.amount !== null && posting.currency === currency,
      );
      if (explicit.length > 0) {
        const inferredCents = explicit.reduce(
          (sum, posting) => sum + Math.round((posting.amount ?? 0) * 100),
          0,
        );
        const target = elidedIncome[0];
        if (target) {
          addIncome(target.account, inferredCents);
          matched = true;
        }
      }
    }

    if (matched) incomeTransactionIndexes.add(txIndex);
  });

  const categories: MonthlyCategory[] = [...totals.entries()]
    .map(([account, value]) => ({
      account,
      label: incomeLabel(account),
      total: value.cents / 100,
      count: value.count,
    }))
    .filter((item) => item.total !== 0)
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, "ru"));

  const totalCents = [...totals.values()].reduce((sum, item) => sum + item.cents, 0);

  return {
    month,
    currency,
    totalIncome: totalCents / 100,
    transactionCount: incomeTransactionIndexes.size,
    categories,
  };
}

export interface ValidationContext {
  accounts: readonly string[];
  allowedCurrencies: readonly string[];
  today: string;
  minDate?: string;
}

/**
 * Проверяет извлечение LLM по правилам предметной области.
 * Возвращает человекочитаемые причины и (при успехе) нормализованный черновик.
 */
export function validateExtraction(extraction: Extraction, context: ValidationContext): ValidationResult {
  const issues: ValidationIssue[] = [];
  const add = (field: string, message: string): void => {
    issues.push({ field, message });
  };

  // --- type ---
  const type: TransactionType | null = extraction.type;
  if (type === null) {
    add("type", "Не удалось определить тип операции: расход, доход или перевод.");
  }

  // --- payee / narration ---
  const payee = sanitizeSingleLine(extraction.payee, 120);
  const narration = sanitizeSingleLine(extraction.narration, 160);
  if (!payee) add("payee", "Не указано место или контрагент операции (payee).");
  if (!narration) add("narration", "Не указано короткое описание операции (narration).");

  // --- date ---
  const date = typeof extraction.date === "string" ? extraction.date.trim() : "";
  if (!date) {
    add("date", "Не указана дата операции.");
  } else if (!isValidDateString(date)) {
    add("date", `Некорректная дата «${date}»: ожидается реальная дата в формате YYYY-MM-DD.`);
  } else if (date > context.today) {
    add("date", `Дата операции ${date} позже сегодняшней (${context.today}).`);
  } else if (date < (context.minDate ?? MIN_TRANSACTION_DATE)) {
    add("date", `Дата операции ${date} слишком ранняя для журнала.`);
  }

  // --- amount ---
  const amount = extraction.amount;
  if (amount === null || amount === undefined) {
    add("amount", "Не указана сумма операции.");
  } else if (!Number.isFinite(amount)) {
    add("amount", "Сумма операции не является конечным числом.");
  } else if (amount <= 0) {
    add("amount", "Сумма операции должна быть больше нуля — похоже, она не распознана.");
  } else if (amount > MAX_AMOUNT) {
    add("amount", "Сумма операции слишком велика — проверьте, нет ли лишних разрядов.");
  }

  // --- currency ---
  const currency = (extraction.currency ?? "").trim().toUpperCase();
  if (!currency) {
    add("currency", "Не указана валюта операции.");
  } else if (!CURRENCY_RE.test(currency)) {
    add("currency", `Некорректный код валюты «${currency}».`);
  } else if (!context.allowedCurrencies.includes(currency)) {
    add(
      "currency",
      `Валюта ${currency} не поддерживается: журнал ведётся в ${context.allowedCurrencies.join(", ")}.`,
    );
  }

  // --- accounts ---
  const whitelist = new Set(context.accounts);
  const source = extraction.source_account?.trim() ?? "";
  const target = extraction.target_account?.trim() ?? "";
  if (!source) {
    add("source_account", "Не указан счёт списания (source_account).");
  } else if (!ACCOUNT_RE.test(source)) {
    add("source_account", `Некорректное имя счёта «${source}».`);
  } else if (!whitelist.has(source)) {
    add("source_account", `Счёт «${source}» отсутствует в списке открытых счетов ledger.beancount.`);
  }
  if (!target) {
    add("target_account", "Не указан счёт назначения или категория (target_account).");
  } else if (!ACCOUNT_RE.test(target)) {
    add("target_account", `Некорректное имя счёта «${target}».`);
  } else if (!whitelist.has(target)) {
    add("target_account", `Счёт «${target}» отсутствует в списке открытых счетов ledger.beancount.`);
  }

  const accountsWellFormed = Boolean(source) && Boolean(target) && ACCOUNT_RE.test(source) && ACCOUNT_RE.test(target);
  if (type && accountsWellFormed) {
    const sourceRoot = accountRoot(source);
    const targetRoot = accountRoot(target);
    if (type === "expense") {
      if (sourceRoot !== "Assets") {
        add("source_account", "Для расхода source_account должен быть счётом Assets:… (откуда ушли деньги).");
      }
      if (targetRoot !== "Expenses") {
        add("target_account", "Для расхода target_account должен быть счётом Expenses:… (категория траты).");
      }
    } else if (type === "income") {
      if (sourceRoot !== "Assets") {
        add("source_account", "Для дохода source_account должен быть счётом Assets:… (куда пришли деньги).");
      }
      if (targetRoot !== "Income") {
        add("target_account", "Для дохода target_account должен быть счётом Income:… (источник дохода).");
      }
    } else if (type === "transfer") {
      if (sourceRoot !== "Assets" || targetRoot !== "Assets") {
        add("source_account", "Для перевода оба счёта — source_account и target_account — должны быть счетами Assets:….");
      } else if (source === target) {
        add("target_account", "Для перевода счета списания и зачисления должны различаться.");
      }
    }
  }

  if (issues.length > 0 || !type || amount === null) {
    return { ok: false, issues, draft: null };
  }

  const draft: TransactionDraft = {
    date,
    payee,
    narration,
    type,
    amount: roundMoney(amount),
    currency,
    source_account: source,
    target_account: target,
  };
  return { ok: true, issues: [], draft };
}

/** Краткое название типа операции для сообщений. */
export function typeLabel(type: TransactionType): string {
  if (type === "expense") return "расход";
  if (type === "income") return "доход";
  return "перевод";
}

/** Заголовок текстовой сводки расходов за месяц. */
export function formatStatsHeader(stats: MonthlyStats): string {
  return `Расходы за ${formatMonthLabel(stats.month)}`;
}

/** Заголовок текстовой сводки доходов за месяц. */
export function formatIncomeHeader(stats: MonthlyIncomeStats): string {
  return `Доходы за ${formatMonthLabel(stats.month)}`;
}
