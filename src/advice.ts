/**
 * Детерминированная оценка месячных финансов.
 *
 * Модуль не вызывает LLM: совет строится только по суммам доходов и расходов
 * из ledger.beancount. Это ориентир, а не индивидуальная финансовая консультация.
 */
import type { MonthlyAdvice, MonthlyIncomeStats, MonthlyStats } from "./types";
import { formatPercent, formatRub, roundMoney } from "./utils";

/** Сумма со знаком для строки баланса: «+2 999,50 ₽», «−170,50 ₽», «0,00 ₽». */
export function formatSignedRub(amount: number): string {
  const rounded = roundMoney(amount);
  if (rounded > 0) return `+${formatRub(rounded)}`;
  if (rounded < 0) return `−${formatRub(Math.abs(rounded))}`;
  return formatRub(0);
}

function largestCategory(expenses: MonthlyStats): { label: string; total: number } | null {
  const top = expenses.categories.find((category) => category.total > 0);
  return top ? { label: top.label, total: top.total } : null;
}

function topCategoryNote(expenses: MonthlyStats): string {
  const top = largestCategory(expenses);
  if (!top) return "";
  return ` Крупнейшая категория — «${top.label}» (${formatRub(top.total)}, ${formatPercent(top.total, expenses.totalExpenses)} расходов).`;
}

/**
 * Сравнивает доходы и расходы за месяц и возвращает короткий совет.
 *
 * Порог считается по доле расходов от дохода:
 *  - больше 100% — расходы превышают доходы;
 *  - 90–100% — тратится почти весь доход;
 *  - 70–90% — стоит сократить крупнейшую категорию;
 *  - 50–70% — нормальный баланс;
 *  - меньше 50% — хороший баланс, значительная часть дохода остаётся.
 * Если доходов в журнале нет, сравнивать не с чем — совет просит добавить доходы.
 */
export function buildMonthlyAdvice(
  expenses: MonthlyStats,
  income: MonthlyIncomeStats,
): MonthlyAdvice {
  const expenseTotal = roundMoney(expenses.totalExpenses);
  const incomeTotal = roundMoney(income.totalIncome);
  const note = topCategoryNote(expenses);

  if (incomeTotal <= 0) {
    if (expenseTotal > 0) {
      return {
        level: "warning",
        emoji: "⚠️",
        text: `Доходов за этот месяц в журнале нет, поэтому оценить нагрузку нельзя. Расходы — ${formatRub(expenseTotal)}.${note} Если доходы были, добавьте их в журнал — появится сравнение и точный совет.`,
      };
    }
    return {
      level: "neutral",
      emoji: "ℹ️",
      text: "За этот месяц пока нет ни доходов, ни расходов — советовать пока нечего.",
    };
  }

  if (expenseTotal <= 0) {
    return {
      level: "positive",
      emoji: "✅",
      text: `Расходов за месяц нет — доходы ${formatRub(incomeTotal)} остаются в плюсе.`,
    };
  }

  const balance = roundMoney(incomeTotal - expenseTotal);
  const ratio = expenseTotal / incomeTotal;

  if (expenseTotal > incomeTotal) {
    return {
      level: "warning",
      emoji: "⚠️",
      text: `Расходы превышают доходы на ${formatRub(roundMoney(expenseTotal - incomeTotal))}: потрачено ${formatRub(expenseTotal)} при доходе ${formatRub(incomeTotal)} (${formatPercent(expenseTotal, incomeTotal)} дохода). Вы тратите больше, чем получаете, — стоит сократить расходы.${note}`,
    };
  }

  if (ratio >= 0.9) {
    return {
      level: "warning",
      emoji: "⚠️",
      text: `Вы тратите почти весь доход: расходы — ${formatPercent(expenseTotal, incomeTotal)} дохода, свободно ${formatRub(balance)}. До следующего поступления лучше оставить запас.${note}`,
    };
  }

  if (ratio >= 0.7) {
    return {
      level: "neutral",
      emoji: "🟡",
      text: `Расходы занимают ${formatPercent(expenseTotal, incomeTotal)} дохода, свободный остаток — ${formatRub(balance)}. Стоит присмотреться к крупнейшей категории.${note}`,
    };
  }

  if (ratio >= 0.5) {
    return {
      level: "neutral",
      emoji: "🙂",
      text: `Расходы — ${formatPercent(expenseTotal, incomeTotal)} дохода, остаётся ${formatRub(balance)}. Баланс нормальный; до 30% дохода можно откладывать.${note}`,
    };
  }

  return {
    level: "positive",
    emoji: "✅",
    text: `Хороший баланс: расходы — ${formatPercent(expenseTotal, incomeTotal)} дохода, удаётся сохранить ${formatRub(balance)} (${formatPercent(balance, incomeTotal)} дохода).${note}`,
  };
}
