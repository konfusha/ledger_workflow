/**
 * Конфигурация Worker и предметной области.
 * Здесь нет секретов: значения приходят из env (Cloudflare Secrets / .dev.vars).
 */

export interface Env {
  // Telegram
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ALLOWED_USER_ID: string;
  // GitHub
  GITHUB_TOKEN: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH?: string;
  GITHUB_LEDGER_PATH?: string;
  GITHUB_PENDING_DIR?: string;
  // LLM
  LLM_PROVIDER?: string;
  LLM_BASE_URL?: string;
  LLM_API_KEY: string;
  LLM_MODEL?: string;
  LLM_TIMEOUT_MS?: string;
  LLM_MAX_ATTEMPTS?: string;
  GIGACHAT_OAUTH_URL?: string;
  GIGACHAT_SCOPE?: string;
  // Правила
  APP_TIMEZONE?: string;
  CONFIRMATION_THRESHOLD?: string;
  CONFIDENCE_THRESHOLD?: string;
  ALLOWED_CURRENCIES?: string;
  PENDING_TTL_MINUTES?: string;
  MAX_IMAGE_MB?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_LLM_MODEL = "qwen/qwen2.5-vl-72b-instruct:free";
export const DEFAULT_GIGACHAT_BASE_URL = "https://api.giga.chat/v1";
export const DEFAULT_GIGACHAT_MODEL = "GigaChat-2-Max";
export const DEFAULT_GIGACHAT_OAUTH_URL = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth";
export const DEFAULT_GIGACHAT_SCOPE = "GIGACHAT_API_PERS";

export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const DEFAULT_GITHUB_BRANCH = "main";
export const DEFAULT_LEDGER_PATH = "ledger.beancount";
export const DEFAULT_PENDING_DIR = ".assistant";

export const DEFAULT_TIMEZONE = "Europe/Moscow";
export const DEFAULT_CONFIRMATION_THRESHOLD = 5000;
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.75;
export const DEFAULT_PENDING_TTL_MINUTES = 24 * 60;
export const DEFAULT_MAX_IMAGE_MB = 8;
export const DEFAULT_LLM_TIMEOUT_MS = 25_000;
export const DEFAULT_LLM_MAX_ATTEMPTS = 2;
export const MAX_LEDGER_BYTES = 900_000;

/**
 * Fallback-whitelist счетов. Используется, только если в ledger.beancount
 * нет ни одной директивы `open` (например, файл ещё не заполнен).
 */
export const FALLBACK_ACCOUNTS: readonly string[] = [
  "Assets:Bank:Main",
  "Assets:Bank:Savings",
  "Assets:Cash",
  "Income:Scholarship",
  "Income:Salary",
  "Income:Other",
  "Expenses:Cafe",
  "Expenses:Groceries",
  "Expenses:Transport",
  "Expenses:Education",
  "Expenses:Entertainment",
  "Expenses:Health",
  "Expenses:Housing",
  "Expenses:Shopping",
  "Expenses:Other",
  "Equity:Opening-Balances",
];

/** Пояснения к счетам для системного промпта и человекочитаемых подписей. */
export const ACCOUNT_HINTS: Readonly<Record<string, string>> = {
  "Assets:Bank:Main": "основной банковский счёт: карта, СБП, безналичные покупки и поступления",
  "Assets:Bank:Savings": "накопительный счёт или вклад",
  "Assets:Cash": "наличные деньги",
  "Income:Scholarship": "стипендия",
  "Income:Salary": "зарплата",
  "Income:Other": "прочие поступления: подарки, кэшбэк, возвраты",
  "Expenses:Cafe": "кафе, кофейни, столовые, фастфуд, шаверма, перекусы",
  "Expenses:Groceries": "продукты в супермаркетах и магазинах",
  "Expenses:Transport": "метро, автобус, такси, каршеринг, бензин, билеты",
  "Expenses:Education": "обучение, курсы, учебники, тетради, канцелярия",
  "Expenses:Entertainment": "кино, концерты, игры, подписки, развлечения",
  "Expenses:Health": "аптека, врачи, анализы, лечение, спортзал",
  "Expenses:Housing": "аренда, общежитие, ЖКУ, интернет, мобильная связь",
  "Expenses:Shopping": "одежда, обувь, техника, товары длительного пользования",
  "Expenses:Other": "расходы, не подходящие к другим категориям",
  "Equity:Opening-Balances": "только для начальных остатков; не выбирать для обычных операций",
};

export const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  "Expenses:Cafe": "Кафе и перекусы",
  "Expenses:Groceries": "Продукты",
  "Expenses:Transport": "Транспорт",
  "Expenses:Education": "Образование",
  "Expenses:Entertainment": "Развлечения",
  "Expenses:Health": "Здоровье",
  "Expenses:Housing": "Жильё и связь",
  "Expenses:Shopping": "Покупки",
  "Expenses:Other": "Прочее",
};

export function categoryLabel(account: string): string {
  return CATEGORY_LABELS[account] ?? account.replace(/^Expenses:/, "").replace(/:/g, " · ");
}

export const INCOME_LABELS: Readonly<Record<string, string>> = {
  "Income:Scholarship": "Стипендия",
  "Income:Salary": "Зарплата",
  "Income:Other": "Прочие доходы",
};

export function incomeLabel(account: string): string {
  return INCOME_LABELS[account] ?? account.replace(/^Income:/, "").replace(/:/g, " · ");
}

/**
 * Начальный ledger, который Worker создаёт в GitHub, если файла ещё нет.
 * Содержит только директивы open (без выдуманных операций).
 * Пример с операциями для тестов и демо: examples/sample_ledger.beancount.
 */
export const STARTER_LEDGER = `; ledger.beancount — персональный учёт (Beancount)
; Файл создан AI-ассистентом автоматически. Формат: https://beancount.github.io/docs/
option "title" "Личный учёт"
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
`;

/** Значение обязательной переменной окружения; плейсхолдеры CHANGE_ME_* отвергаются. */
export function requireEnv(env: Env, key: keyof Env): string {
  const raw = env[key];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || /^CHANGE_ME/i.test(value)) {
    throw new ConfigError(`Не задана переменная окружения ${String(key)} (или остался плейсхолдер CHANGE_ME_*).`);
  }
  return value;
}

export function readIntegerEnv(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new ConfigError(`${name}: ожидается целое число, получено «${raw}».`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name}: допустимый диапазон ${min}…${max}, получено ${value}.`);
  }
  return value;
}

export function readNumberEnv(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().replace(",", ".");
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new ConfigError(`${name}: ожидается число в диапазоне ${min}…${max}, получено «${raw}».`);
  }
  return value;
}

export interface CoreConfig {
  allowedUserId: number;
  timezone: string;
  confirmationThreshold: number;
  confidenceThreshold: number;
  allowedCurrencies: string[];
  pendingTtlMinutes: number;
  maxImageBytes: number;
}

export function getCoreConfig(env: Env): CoreConfig {
  const allowedRaw = requireEnv(env, "ALLOWED_USER_ID");
  if (!/^\d+$/.test(allowedRaw)) {
    throw new ConfigError("ALLOWED_USER_ID должен быть числовым Telegram user id.");
  }
  const timezone = env.APP_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
  } catch {
    throw new ConfigError(`APP_TIMEZONE: неизвестная таймзона «${timezone}».`);
  }
  const currencies = (env.ALLOWED_CURRENCIES?.trim() || "RUB")
    .split(",")
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
  if (currencies.length === 0) {
    throw new ConfigError("ALLOWED_CURRENCIES: нужна хотя бы одна валюта (например, RUB).");
  }
  const maxImageMb = readIntegerEnv(env.MAX_IMAGE_MB, "MAX_IMAGE_MB", DEFAULT_MAX_IMAGE_MB, 1, 15);
  return {
    allowedUserId: Number(allowedRaw),
    timezone,
    confirmationThreshold: readNumberEnv(
      env.CONFIRMATION_THRESHOLD,
      "CONFIRMATION_THRESHOLD",
      DEFAULT_CONFIRMATION_THRESHOLD,
      1,
      1_000_000_000,
    ),
    confidenceThreshold: readNumberEnv(
      env.CONFIDENCE_THRESHOLD,
      "CONFIDENCE_THRESHOLD",
      DEFAULT_CONFIDENCE_THRESHOLD,
      0,
      1,
    ),
    allowedCurrencies: currencies,
    pendingTtlMinutes: readIntegerEnv(
      env.PENDING_TTL_MINUTES,
      "PENDING_TTL_MINUTES",
      DEFAULT_PENDING_TTL_MINUTES,
      1,
      60 * 24 * 30,
    ),
    maxImageBytes: maxImageMb * 1024 * 1024,
  };
}
