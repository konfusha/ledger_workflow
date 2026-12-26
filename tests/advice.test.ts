import { describe, expect, it } from "vitest";
import { buildMonthlyAdvice, formatSignedRub } from "../src/advice";
import type { MonthlyCategory, MonthlyIncomeStats, MonthlyStats } from "../src/types";

function expenseStats(total: number, categories: MonthlyCategory[] = []): MonthlyStats {
  return {
    month: "2026-12",
    currency: "RUB",
    totalExpenses: total,
    transactionCount: categories.reduce((sum, category) => sum + category.count, 0),
    categories,
  };
}

function incomeStats(total: number): MonthlyIncomeStats {
  return {
    month: "2026-12",
    currency: "RUB",
    totalIncome: total,
    transactionCount: total > 0 ? 1 : 0,
    categories:
      total > 0
        ? [{ account: "Income:Scholarship", label: "Стипендия", total, count: 1 }]
        : [],
  };
}

describe("formatSignedRub", () => {
  it("добавляет плюс/минус и округляет до копеек", () => {
    expect(formatSignedRub(2999.5)).toBe("+2 999,50 ₽");
    expect(formatSignedRub(-170.5)).toBe("−170,50 ₽");
    expect(formatSignedRub(0)).toBe("0,00 ₽");
  });
});

describe("buildMonthlyAdvice", () => {
  it("предупреждает, если расходы превышают доходы, и называет крупнейшую категорию", () => {
    const advice = buildMonthlyAdvice(
      expenseStats(5000, [
        { account: "Expenses:Cafe", label: "Кафе и перекусы", total: 3000, count: 2 },
        { account: "Expenses:Groceries", label: "Продукты", total: 2000, count: 1 },
      ]),
      incomeStats(4000),
    );
    expect(advice.level).toBe("warning");
    expect(advice.emoji).toBe("⚠️");
    expect(advice.text).toContain("Расходы превышают доходы на 1 000,00 ₽");
    expect(advice.text).toContain("потрачено 5 000,00 ₽ при доходе 4 000,00 ₽");
    expect(advice.text).toContain("125,0%");
    expect(advice.text).toContain("Кафе и перекусы");
    expect(advice.text).toContain("60,0%");
  });

  it("предупреждает, если тратится почти весь доход (90–100%)", () => {
    const advice = buildMonthlyAdvice(expenseStats(9500), incomeStats(10000));
    expect(advice.level).toBe("warning");
    expect(advice.emoji).toBe("⚠️");
    expect(advice.text).toContain("почти весь доход");
    expect(advice.text).toContain("95,0%");
    expect(advice.text).toContain("500,00 ₽");
  });

  it("советует присмотреться к расходам при 70–90% дохода", () => {
    const advice = buildMonthlyAdvice(expenseStats(7500), incomeStats(10000));
    expect(advice.level).toBe("neutral");
    expect(advice.emoji).toBe("🟡");
    expect(advice.text).toContain("75,0%");
    expect(advice.text).toContain("2 500,00 ₽");
    expect(advice.text).toContain("крупнейшей категории");
  });

  it("считает баланс нормальным при 50–70% дохода", () => {
    const advice = buildMonthlyAdvice(expenseStats(6000), incomeStats(10000));
    expect(advice.level).toBe("neutral");
    expect(advice.emoji).toBe("🙂");
    expect(advice.text).toContain("60,0%");
    expect(advice.text).toContain("4 000,00 ₽");
    expect(advice.text).toContain("Баланс нормальный");
  });

  it("хвалит за хороший баланс, если расходы меньше 50% дохода", () => {
    const advice = buildMonthlyAdvice(
      expenseStats(1500.5, [
        { account: "Expenses:Groceries", label: "Продукты", total: 1280.5, count: 1 },
        { account: "Expenses:Cafe", label: "Кафе и перекусы", total: 220, count: 1 },
      ]),
      incomeStats(4500),
    );
    expect(advice.level).toBe("positive");
    expect(advice.emoji).toBe("✅");
    expect(advice.text).toContain("Хороший баланс");
    expect(advice.text).toContain("33,3%");
    expect(advice.text).toContain("2 999,50 ₽");
    expect(advice.text).toContain("66,7%");
    expect(advice.text).toContain("Продукты");
  });

  it("предупреждает, что доходов в журнале нет, и не делает вывод о перерасходе", () => {
    const advice = buildMonthlyAdvice(
      expenseStats(220, [{ account: "Expenses:Cafe", label: "Кафе и перекусы", total: 220, count: 1 }]),
      incomeStats(0),
    );
    expect(advice.level).toBe("warning");
    expect(advice.emoji).toBe("⚠️");
    expect(advice.text).toContain("Доходов за этот месяц в журнале нет");
    expect(advice.text).toContain("Расходы — 220,00 ₽");
    expect(advice.text).toContain("добавьте их в журнал");
  });

  it("обрабатывает крайние случаи: только доход, только расходы и пустой месяц", () => {
    const onlyIncome = buildMonthlyAdvice(expenseStats(0), incomeStats(4500));
    expect(onlyIncome.level).toBe("positive");
    expect(onlyIncome.text).toContain("Расходов за месяц нет");

    const empty = buildMonthlyAdvice(expenseStats(0), incomeStats(0));
    expect(empty.level).toBe("neutral");
    expect(empty.text).toContain("ни доходов, ни расходов");
  });
});
