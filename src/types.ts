/** Тип финансовой операции. */
export type TransactionType = "expense" | "income" | "transfer";

/** Вход, который реально уходит в LLM (после детерминированной проверки). */
export type InputKind = "text" | "photo_with_caption" | "photo_only";

/**
 * Результат извлечения данных моделью.
 * Поля намеренно nullable: LLM может не заполнить часть полей, и это должно
 * привести к ветке уточнения, а не к исключению или записи мусора в ledger.
 */
export interface Extraction {
  is_financial_event: boolean;
  rejection_reason: string | null;
  date: string | null;
  payee: string | null;
  narration: string | null;
  type: TransactionType | null;
  amount: number | null;
  currency: string | null;
  source_account: string | null;
  target_account: string | null;
  confidence: number;
  missing_fields: string[];
}

/** Проверенная и нормализованная транзакция — единственный вход для сборщика Beancount. */
export interface TransactionDraft {
  date: string;
  payee: string;
  narration: string;
  type: TransactionType;
  amount: number;
  currency: string;
  source_account: string;
  target_account: string;
}

/** Ошибка бизнес-валидации, привязанная к полю схемы. */
export interface ValidationIssue {
  field: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
  draft: TransactionDraft | null;
}

export interface MonthlyCategory {
  account: string;
  label: string;
  total: number;
  count: number;
}

export interface MonthlyStats {
  month: string;
  currency: string;
  totalExpenses: number;
  transactionCount: number;
  categories: MonthlyCategory[];
}

export interface MonthlyIncomeStats {
  month: string;
  currency: string;
  totalIncome: number;
  transactionCount: number;
  categories: MonthlyCategory[];
}

export type AdviceLevel = "positive" | "neutral" | "warning";

export interface MonthlyAdvice {
  level: AdviceLevel;
  emoji: string;
  text: string;
}

export interface ParsedPosting {
  account: string;
  amount: number | null;
  currency: string | null;
}

export interface ParsedTransaction {
  date: string;
  flag: string;
  payee: string;
  narration: string;
  postings: ParsedPosting[];
  raw: string;
}

export interface ImagePayload {
  dataUrl: string;
  mimeType: string;
  bytes: number;
}
