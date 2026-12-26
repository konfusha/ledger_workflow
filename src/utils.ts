/** Кодирует байты в base64 без переполнения стека на больших изображениях. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** Декодирует base64 (переносы строк из GitHub API игнорируются) в байты. */
export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64EncodeUtf8(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function base64DecodeUtf8(base64: string): string {
  return new TextDecoder("utf-8").decode(base64ToBytes(base64));
}

/** Экранирование для Telegram parse_mode=HTML (текст и значения атрибутов). */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Удаляет управляющие символы, схлопывает пробелы и ограничивает длину. */
export function sanitizeSingleLine(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLength).trim();
}

/** Обрезает строку для логов/превью. */
export function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

const RUB_FORMATTER = new Intl.NumberFormat("ru-RU", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Детерминированное форматирование суммы: «4 670,50 ₽». */
export function formatRub(amount: number): string {
  const normalized = Object.is(amount, -0) ? 0 : amount;
  const formatted = RUB_FORMATTER.format(normalized).replace(/[\u00A0\u202F]/g, " ");
  return `${formatted} ₽`;
}

export function formatPercent(part: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0) return "—";
  const value = (part / total) * 100;
  return `${value.toFixed(1).replace(".", ",")}%`;
}

const MONTHS_RU = [
  "январь",
  "февраль",
  "март",
  "апрель",
  "май",
  "июнь",
  "июль",
  "август",
  "сентябрь",
  "октябрь",
  "ноябрь",
  "декабрь",
] as const;

export function formatMonthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return month;
  const monthIndex = Number(match[2]) - 1;
  const label = MONTHS_RU[monthIndex];
  return label ? `${label} ${match[1]}` : month;
}

export function pluralRu(count: number, forms: [string, string, string]): string {
  const abs = Math.abs(count) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}

/** Текущая дата YYYY-MM-DD в заданной IANA-таймзоне. */
export function getDateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Криптостойкий идентификатор заявки на подтверждение (24 hex-символа). */
export function randomHex(byteLength = 12): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Сравнение строк за постоянное время (для секрета webhook). */
export function timingSafeEqualString(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function roundMoney(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Русская форма множественного числа: 1 операция, 2 операции, 5 операций. */
export function operationsLabel(count: number): string {
  return `${count} ${pluralRu(count, ["операция", "операции", "операций"])}`;
}
