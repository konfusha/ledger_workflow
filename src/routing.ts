/**
 * Чистая логика ветвления (без сети и Telegram).
 * Используется Worker'ом и тестируется отдельно.
 */
import type { Extraction, ValidationResult } from "./types";

export type RoutingBranch = "reject" | "clarify" | "confirm" | "write";

export interface RoutingOptions {
  confidenceThreshold: number;
  confirmationThreshold: number;
}

export interface RoutingDecision {
  branch: RoutingBranch;
  reasons: string[];
}

const MISSING_FIELD_LABELS: Readonly<Record<string, string>> = {
  type: "тип операции (расход, доход или перевод)",
  payee: "место или контрагент операции",
  narration: "краткое описание покупки",
  date: "дата операции",
  amount: "сумма операции",
  currency: "валюта операции",
  source_account: "счёт списания / зачисления",
  target_account: "счёт назначения или категория расхода",
};

export function missingFieldLabel(field: string): string {
  return MISSING_FIELD_LABELS[field] ?? field;
}

/**
 * Ветвление этапа 4:
 *  1) reject  — не финансовая операция (is_financial_event=false);
 *  2) clarify — не хватает данных, низкая уверенность или ошибка валидации;
 *  3) confirm — сумма >= порога или доход (нужно подтверждение кнопкой);
 *  4) write   — стандартная автоматическая запись.
 *
 * Ветка 2 имеет приоритет над ветками 3–4: непроверенные данные не попадают
 * даже в предпросмотр подтверждения.
 */
export function decideRouting(
  extraction: Extraction,
  validation: ValidationResult,
  options: RoutingOptions,
): RoutingDecision {
  if (!extraction.is_financial_event) {
    return { branch: "reject", reasons: [] };
  }

  const reasons: string[] = [];

  if (extraction.missing_fields.length > 0) {
    for (const field of extraction.missing_fields) {
      reasons.push(`Не хватает данных: ${missingFieldLabel(field)}.`);
    }
  }

  if (extraction.confidence < options.confidenceThreshold) {
    const percent = Math.round(Math.max(0, extraction.confidence) * 100);
    const thresholdPercent = Math.round(options.confidenceThreshold * 100);
    reasons.push(
      `Уверенность распознавания ${percent}% ниже порога ${thresholdPercent}%.`,
    );
  }

  if (!validation.ok) {
    for (const issue of validation.issues) {
      // Не дублируем общую фразу, если поле уже названо в missing_fields.
      const alreadyCovered = extraction.missing_fields.includes(issue.field);
      if (alreadyCovered) continue;
      reasons.push(issue.message);
    }
    // Если все причины validation совпали с missing_fields, всё равно нужна причина.
    if (reasons.length === 0) {
      reasons.push("Проверка данных не пройдена — уточните параметры операции.");
    }
  }

  if (reasons.length > 0 || !validation.draft) {
    return { branch: "clarify", reasons };
  }

  const draft = validation.draft;
  if (draft.amount >= options.confirmationThreshold || draft.type === "income") {
    const reasons: string[] = [];
    if (draft.type === "income") reasons.push("Это поступление (доход) — требуется подтверждение.");
    if (draft.amount >= options.confirmationThreshold) {
      reasons.push(
        `Сумма ${draft.amount.toFixed(2)} ${draft.currency} достигла порога подтверждения ${options.confirmationThreshold}.`,
      );
    }
    return { branch: "confirm", reasons };
  }

  return { branch: "write", reasons: [] };
}
