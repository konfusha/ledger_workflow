export type LogLevel = "info" | "warn" | "error";

/**
 * Структурированное логирование этапов конвейера.
 * Каждая строка — самостоятельный JSON-объект: его удобно читать в `wrangler tail`
 * и фильтровать по полю `stage`/`event`.
 *
 * ВАЖНО: сюда никогда не передаются токены, ключи, содержимое `.dev.vars`
 * и base64-изображения. Секреты не должны попадать даже в логи ошибок.
 */
export function logEvent(
  stage: string,
  event: string,
  data: Record<string, unknown> = {},
  level: LogLevel = "info",
): void {
  const record = {
    ts: new Date().toISOString(),
    level,
    stage,
    event,
    ...data,
  };
  const line = JSON.stringify(record);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/** Безопасное представление ошибки для лога (без стека и без секретов). */
export function errorSummary(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const summary: Record<string, unknown> = {
      name: error.name,
      message: error.message,
    };
    const maybe = error as Error & { code?: unknown; status?: unknown };
    if (typeof maybe.code === "string") summary.code = maybe.code;
    if (typeof maybe.status === "number") summary.status = maybe.status;
    return summary;
  }
  return { message: String(error) };
}
