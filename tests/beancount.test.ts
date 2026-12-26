import { describe, expect, it } from "vitest";
import {
  appendTransactionToLedger,
  categoryCandidates,
  changeTransactionAmount,
  changeTransactionCategory,
  changeTransactionDate,
  changeTransactionNarration,
  changeTransactionPayee,
  deleteTransactionBlock,
  formatBeancountTransaction,
  formatIncomeHeader,
  parseAmountInput,
  parseDateInput,
  parseMonthlyIncomeStats,
  parseMonthlyStats,
  parseOpenAccounts,
  parseTransactionBlocks,
  parseTransactions,
  resolveAccounts,
  transactionBlockId,
  validateExtraction,
} from "../src/beancount";
import { FALLBACK_ACCOUNTS, STARTER_LEDGER } from "../src/config";
import { decideRouting } from "../src/routing";
import type { Extraction, TransactionDraft, ValidationResult } from "../src/types";

const TODAY = "2026-12-25";

const LEDGER = `option "operating_currency" "RUB"

2020-01-01 open Assets:Bank:Main RUB
2020-01-01 open Assets:Cash RUB
2020-01-01 open Expenses:Cafe RUB
2020-01-01 open Expenses:Groceries RUB
2020-01-01 open Income:Scholarship RUB
2020-01-01 open Equity:Opening-Balances RUB

; комментарий с open Assets:Fake
2026-12-01 * "ИТМО" "Стипендия за ноябрь"
  Assets:Bank:Main    4500.00 RUB
  Income:Scholarship

2026-12-03 * "ВкусВилл" "Продукты \\"на неделю\\""
  Expenses:Groceries    1280.50 RUB
  Assets:Bank:Main

2026-12-05 * "ИТМО" "Кофе в кампусе"
  Expenses:Cafe    220.00 RUB
  Assets:Cash

2026-12-10 * "Возврат" "Кэшбэк в кафе"
  Expenses:Cafe    -20.00 RUB
  Assets:Bank:Main

2026-11-28 * "Старый чек" "Кофе"
  Expenses:Cafe    150.00 RUB
  Assets:Cash
`;

function extraction(overrides: Partial<Extraction> = {}): Extraction {
  return {
    is_financial_event: true,
    rejection_reason: null,
    date: TODAY,
    payee: "Шаверма у метро",
    narration: "Шаверма и чай",
    type: "expense",
    amount: 340,
    currency: "RUB",
    source_account: "Assets:Bank:Main",
    target_account: "Expenses:Cafe",
    confidence: 0.95,
    missing_fields: [],
    ...overrides,
  };
}

function ctx(accounts: string[] = [...FALLBACK_ACCOUNTS]) {
  return { accounts, allowedCurrencies: ["RUB"], today: TODAY };
}

describe("parseOpenAccounts / resolveAccounts", () => {
  it("извлекает счета из open-директив, игнорируя комментарии и дубли", () => {
    expect(parseOpenAccounts(LEDGER)).toEqual([
      "Assets:Bank:Main",
      "Assets:Cash",
      "Expenses:Cafe",
      "Expenses:Groceries",
      "Income:Scholarship",
      "Equity:Opening-Balances",
    ]);
  });

  it("поддерживает open без даты и возвращает fallback при отсутствии open", () => {
    expect(parseOpenAccounts("open Assets:Bank:Main RUB\n; open Assets:X\n")).toEqual(["Assets:Bank:Main"]);
    const resolved = resolveAccounts("; пустой журнал\n");
    expect(resolved.source).toBe("fallback");
    expect(resolved.accounts).toEqual([...FALLBACK_ACCOUNTS]);
  });

  it("STARTER_LEDGER содержит все счета fallback-списка", () => {
    const opened = parseOpenAccounts(STARTER_LEDGER);
    for (const account of FALLBACK_ACCOUNTS) expect(opened).toContain(account);
  });
});

describe("formatBeancountTransaction / appendTransactionToLedger", () => {
  it("собирает расход: target получает +amount, source без суммы", () => {
    const tx = formatBeancountTransaction({
      date: "2026-12-25",
      payee: "Шаверма у метро",
      narration: "Шаверма и чай",
      type: "expense",
      amount: 340,
      currency: "RUB",
      source_account: "Assets:Bank:Main",
      target_account: "Expenses:Cafe",
    });
    expect(tx).toBe(
      '2026-12-25 * "Шаверма у метро" "Шаверма и чай"\n  Expenses:Cafe    340.00 RUB\n  Assets:Bank:Main',
    );
  });

  it("собирает доход с отрицательным target (Income), чтобы двойная запись сходилась", () => {
    const tx = formatBeancountTransaction({
      date: "2026-12-25",
      payee: "ИТМО",
      narration: "Стипендия",
      type: "income",
      amount: 4500.5,
      currency: "RUB",
      source_account: "Assets:Bank:Main",
      target_account: "Income:Scholarship",
    });
    expect(tx).toBe(
      '2026-12-25 * "ИТМО" "Стипендия"\n  Income:Scholarship    -4500.50 RUB\n  Assets:Bank:Main',
    );
  });

  it("собирает перевод между Assets-счетами", () => {
    const tx = formatBeancountTransaction({
      date: "2026-12-25",
      payee: "Перевод",
      narration: "На накопления",
      type: "transfer",
      amount: 3000,
      currency: "RUB",
      source_account: "Assets:Bank:Main",
      target_account: "Assets:Bank:Savings",
    });
    expect(tx).toContain("  Assets:Bank:Savings    3000.00 RUB\n  Assets:Bank:Main");
  });

  it("экранирует кавычки/слэши и удаляет переводы строк", () => {
    const tx = formatBeancountTransaction({
      date: "2026-12-25",
      payee: 'Кафе "У дома"\nЗлой\\админ',
      narration: "Чай\r\nи пирожок",
      type: "expense",
      amount: 100,
      currency: "RUB",
      source_account: "Assets:Cash",
      target_account: "Expenses:Cafe",
    });
    expect(tx).toContain('2026-12-25 * "Кафе \\"У дома\\" Злой\\\\админ" "Чай и пирожок"');
    expect(tx.split("\n")).toHaveLength(3);
  });

  it("отвергает синтаксически опасные или неположительные данные", () => {
    const base: TransactionDraft = {
      date: "2026-12-25",
      payee: "Тест",
      narration: "Тест",
      type: "expense",
      amount: 100,
      currency: "RUB",
      source_account: "Assets:Cash",
      target_account: "Expenses:Cafe",
    };
    expect(() => formatBeancountTransaction({ ...base, amount: 0 })).toThrow();
    expect(() => formatBeancountTransaction({ ...base, source_account: "Assets:Cash\n  Expenses:Fake" })).toThrow();
    expect(() => formatBeancountTransaction({ ...base, currency: "RUB\n;" })).toThrow();
    expect(() => formatBeancountTransaction({ ...base, date: "2026-02-30" })).toThrow();
  });

  it("добавляет проводку в конец с пустой строкой и нормализует переводы строк", () => {
    const draft: TransactionDraft = {
      date: "2026-12-25",
      payee: "ИТМО",
      narration: "Кофе",
      type: "expense",
      amount: 220,
      currency: "RUB",
      source_account: "Assets:Bank:Main",
      target_account: "Expenses:Cafe",
    };
    const updated = appendTransactionToLedger("option \"title\" \"Test\"\r\n", draft);
    expect(updated).toBe(
      'option "title" "Test"\n\n2026-12-25 * "ИТМО" "Кофе"\n  Expenses:Cafe    220.00 RUB\n  Assets:Bank:Main\n',
    );
    expect(appendTransactionToLedger("", draft).startsWith("2026-12-25")).toBe(true);
  });
});

describe("parseTransactions", () => {
  it("разбирает заголовки, экранированные строки, проводки и исходные блоки", () => {
    const txs = parseTransactions(LEDGER);
    expect(txs).toHaveLength(5);
    expect(txs[1]).toMatchObject({ date: "2026-12-03", payee: "ВкусВилл", narration: 'Продукты "на неделю"' });
    expect(txs[1]?.postings).toEqual([
      { account: "Expenses:Groceries", amount: 1280.5, currency: "RUB" },
      { account: "Assets:Bank:Main", amount: null, currency: null },
    ]);
    expect(txs[2]?.raw).toContain('2026-12-05 * "ИТМО" "Кофе в кампусе"');
    expect(txs[0]?.postings[0]).toEqual({ account: "Assets:Bank:Main", amount: 4500, currency: "RUB" });
  });
});

describe("parseMonthlyStats", () => {
  it("агрегирует Expenses:* за месяц по категориям с учётом возвратов", () => {
    const stats = parseMonthlyStats(LEDGER, "2026-12", "RUB");
    expect(stats.totalExpenses).toBe(1480.5); // 1280.50 + 220.00 - 20.00
    expect(stats.transactionCount).toBe(3);
    expect(stats.categories).toEqual([
      { account: "Expenses:Groceries", label: "Продукты", total: 1280.5, count: 1 },
      { account: "Expenses:Cafe", label: "Кафе и перекусы", total: 200, count: 2 },
    ]);
  });

  it("не включает операции другого месяца и другой валюты", () => {
    expect(parseMonthlyStats(LEDGER, "2026-11", "RUB").totalExpenses).toBe(150);
    expect(parseMonthlyStats(LEDGER, "2026-12", "USD").categories).toEqual([]);
    expect(parseMonthlyStats("", "2026-12").totalExpenses).toBe(0);
  });
});

describe("parseMonthlyIncomeStats", () => {
  it("агрегирует доходы в формате sample-ledger: сумма на Assets, а Income без суммы", () => {
    const income = parseMonthlyIncomeStats(LEDGER, "2026-12", "RUB");
    expect(income.totalIncome).toBe(4500);
    expect(income.transactionCount).toBe(1);
    expect(income.categories).toEqual([
      { account: "Income:Scholarship", label: "Стипендия", total: 4500, count: 1 },
    ]);
    // Расходы, начальный остаток и чужие месяцы/валюты в доходы не попадают.
    expect(parseMonthlyIncomeStats(LEDGER, "2026-11", "RUB").categories).toEqual([]);
    expect(parseMonthlyIncomeStats(LEDGER, "2026-12", "USD").categories).toEqual([]);
    expect(parseMonthlyIncomeStats("", "2026-12").totalIncome).toBe(0);
  });

  it("поддерживает формат бота (минус на Income), сторнирования, метки и сортировку", () => {
    const ledger = `2020-01-01 open Assets:Bank:Main RUB
2020-01-01 open Income:Scholarship RUB
2020-01-01 open Income:Salary RUB
2020-01-01 open Income:Other RUB

2026-12-25 * "ИТМО" "Стипендия"
  Income:Scholarship    -4500.00 RUB
  Assets:Bank:Main

2026-12-26 * "Работа" "Зарплата"
  Income:Salary    -50000.00 RUB
  Assets:Bank:Main

2026-12-27 * "Банк" "Кэшбэк"
  Income:Other    -1000.00 RUB
  Assets:Bank:Main

2026-12-28 * "Банк" "Сторно кэшбэка"
  Income:Other    300.00 RUB
  Assets:Bank:Main

2026-11-30 * "ИТМО" "Стипендия за ноябрь"
  Income:Scholarship    -4500.00 RUB
  Assets:Bank:Main
`;
    const income = parseMonthlyIncomeStats(ledger, "2026-12", "RUB");
    expect(income.totalIncome).toBe(55200); // 4500 + 50000 + 1000 - 300
    expect(income.transactionCount).toBe(4);
    expect(income.categories).toEqual([
      { account: "Income:Salary", label: "Зарплата", total: 50000, count: 1 },
      { account: "Income:Scholarship", label: "Стипендия", total: 4500, count: 1 },
      { account: "Income:Other", label: "Прочие доходы", total: 700, count: 2 },
    ]);
    expect(formatIncomeHeader(income)).toBe("Доходы за декабрь 2026");
  });
});

describe("validateExtraction", () => {
  it("принимает корректный расход", () => {
    const result = validateExtraction(extraction(), ctx());
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.draft).toMatchObject({ type: "expense", amount: 340, target_account: "Expenses:Cafe" });
  });

  it("принимает корректные доход и перевод", () => {
    const income = validateExtraction(
      extraction({ type: "income", amount: 4500, target_account: "Income:Scholarship" }),
      ctx(),
    );
    expect(income.ok).toBe(true);
    const transfer = validateExtraction(
      extraction({ type: "transfer", amount: 3000, source_account: "Assets:Bank:Main", target_account: "Assets:Bank:Savings" }),
      ctx(),
    );
    expect(transfer.ok).toBe(true);
  });

  it("отклоняет нулевую/отрицательную сумму и отсутствие суммы", () => {
    for (const amount of [0, -10, null]) {
      const result = validateExtraction(extraction({ amount }), ctx());
      expect(result.ok).toBe(false);
      expect(result.issues.map((issue) => issue.field)).toContain("amount");
    }
  });

  it("отклоняет будущую и несуществующую дату", () => {
    for (const date of ["2026-12-26", "2026-02-30", "25.12.2026", "", null]) {
      const result = validateExtraction(extraction({ date }), ctx());
      expect(result.ok).toBe(false);
      expect(result.issues.map((issue) => issue.field)).toContain("date");
    }
  });

  it("отклоняет счет не из whitelist и неверные корни счетов", () => {
    const unknown = validateExtraction(extraction({ target_account: "Expenses:Fake" }), ctx());
    expect(unknown.ok).toBe(false);
    expect(unknown.issues.some((issue) => issue.message.includes("Expenses:Fake"))).toBe(true);

    const wrongExpense = validateExtraction(extraction({ target_account: "Assets:Bank:Main" }), ctx());
    expect(wrongExpense.ok).toBe(false);
    expect(wrongExpense.issues.map((issue) => issue.field)).toContain("target_account");

    const wrongIncome = validateExtraction(
      extraction({ type: "income", target_account: "Expenses:Cafe" }),
      ctx(),
    );
    expect(wrongIncome.ok).toBe(false);

    const sameTransfer = validateExtraction(
      extraction({ type: "transfer", source_account: "Assets:Cash", target_account: "Assets:Cash" }),
      ctx(),
    );
    expect(sameTransfer.ok).toBe(false);
    expect(sameTransfer.issues.map((issue) => issue.field)).toContain("target_account");
  });

  it("отклоняет валюту вне ALLOWED_CURRENCIES и пустые payee/narration", () => {
    const usd = validateExtraction(extraction({ currency: "USD" }), ctx());
    expect(usd.ok).toBe(false);
    expect(usd.issues.map((issue) => issue.field)).toContain("currency");

    const empty = validateExtraction(extraction({ payee: "  ", narration: null }), ctx());
    expect(empty.ok).toBe(false);
    expect(empty.issues.map((issue) => issue.field)).toEqual(expect.arrayContaining(["payee", "narration"]));
  });
});

describe("decideRouting", () => {
  const options = { confidenceThreshold: 0.75, confirmationThreshold: 5000 };
  function route(ext: Extraction, validation?: ValidationResult) {
    const v = validation ?? validateExtraction(ext, ctx());
    return decideRouting(ext, v, options);
  }

  it("ветка 1: нефинансовое событие", () => {
    const ext = extraction({ is_financial_event: false, rejection_reason: "кот", confidence: 0.99 });
    const decision = route(ext);
    expect(decision.branch).toBe("reject");
  });

  it("ветка 2: низкая уверенность, missing_fields, amount<=0 или ошибка валидации", () => {
    expect(route(extraction({ confidence: 0.74 })).branch).toBe("clarify");
    expect(route(extraction({ missing_fields: ["amount"] })).branch).toBe("clarify");
    expect(route(extraction({ amount: 0 })).branch).toBe("clarify");
    expect(route(extraction({ target_account: "Expenses:Unknown" })).branch).toBe("clarify");
  });

  it("ветка 3: доход или сумма >= порога", () => {
    expect(route(extraction({ type: "income", target_account: "Income:Scholarship", amount: 4500 })).branch).toBe("confirm");
    expect(route(extraction({ amount: 5000 })).branch).toBe("confirm");
    expect(route(extraction({ amount: 4999.99 })).branch).toBe("write");
  });

  it("ветка 4: обычный расход или перевод ниже порога", () => {
    expect(route(extraction({ amount: 340 })).branch).toBe("write");
    expect(
      route(extraction({ type: "transfer", amount: 3000, source_account: "Assets:Bank:Main", target_account: "Assets:Bank:Savings" })).branch,
    ).toBe("write");
  });

  it("ветка 2 имеет приоритет над веткой 3 (неподтверждённые данные не показываются к записи)", () => {
    const ext = extraction({ amount: 10000, confidence: 0.5 });
    expect(route(ext).branch).toBe("clarify");
  });

  it("не дублирует причину, если поле уже указано в missing_fields", () => {
    const ext = extraction({ amount: 0, missing_fields: ["amount"] });
    const decision = route(ext);
    expect(decision.branch).toBe("clarify");
    expect(decision.reasons.filter((reason) => reason.includes("сумма") || reason.includes("Сумма"))).toHaveLength(1);
  });
});

describe("parseTransactionBlocks / transactionBlockId", () => {
  it("возвращает блоки с диапазонами строк и стабильными уникальными id", () => {
    const blocks = parseTransactionBlocks(LEDGER);
    expect(blocks).toHaveLength(5);
    const lines = LEDGER.split("\n");
    for (const block of blocks) {
      expect(block.id).toMatch(/^[a-f0-9]{16}$/);
      expect(block.startLine).toBeLessThanOrEqual(block.endLine);
      expect(lines[block.startLine]?.startsWith(block.transaction.date)).toBe(true);
      expect(lines.slice(block.startLine, block.endLine + 1).join("\n").trimEnd()).toBe(
        block.transaction.raw,
      );
      expect(transactionBlockId(block.transaction.raw)).toBe(block.id);
    }
    expect(new Set(blocks.map((block) => block.id)).size).toBe(5);

    // BOM, CRLF, хвостовые переводы строк и пробелы не меняют id.
    const raw = blocks[1]?.transaction.raw ?? "";
    expect(transactionBlockId(`\uFEFF${raw.replace(/\n/g, "\r\n")}\r\n`)).toBe(blockIdOf(raw));
    expect(transactionBlockId(`  ${raw}  \n`)).toBe(blockIdOf(raw));
    expect(transactionBlockId(`${raw}\n\n`)).toBe(transactionBlockId(raw));
    expect(transactionBlockId("2026-12-05 * \"A\" \"B\"\n  Expenses:Cafe    1.00 RUB")).not.toBe(
      transactionBlockId("2026-12-05 * \"A\" \"B\"\n  Expenses:Cafe    2.00 RUB"),
    );
  });
});

function blockIdOf(raw: string): string {
  return parseTransactionBlocks(`option "title" "x"\n\n${raw}\n`)[0]?.id ?? "";
}

describe("parseAmountInput / parseDateInput", () => {
  it("разбирает суммы в разных форматах", () => {
    expect(parseAmountInput("350")).toBe(350);
    expect(parseAmountInput("1 250,50")).toBe(1250.5);
    expect(parseAmountInput("1\u00a0250,50 ₽")).toBe(1250.5);
    expect(parseAmountInput("350 ₽")).toBe(350);
    expect(parseAmountInput("350 руб.")).toBe(350);
    expect(parseAmountInput("350р")).toBe(350);
    expect(parseAmountInput("350 RUB")).toBe(350);
    expect(parseAmountInput(",50")).toBe(0.5);
    expect(parseAmountInput("350.5")).toBe(350.5);
    expect(parseAmountInput("349.99")).toBe(349.99);
    expect(parseAmountInput("349.999")).toBeNull(); // больше двух знаков после разделителя
  });

  it("отклоняет пустые, отрицательные, нулевые и слишком большие суммы", () => {
    for (const value of ["", "   ", "abc", "-350", "0", "0,00", "350,555", "1e3", "12.3.4", "1000000000001"]) {
      expect(parseAmountInput(value), `значение «${value}»`).toBeNull();
    }
  });

  it("разбирает даты ГГГГ-ММ-ДД и ДД.ММ.ГГГГ и отвергает несуществующие", () => {
    expect(parseDateInput("2026-12-20")).toBe("2026-12-20");
    expect(parseDateInput("20.12.2026")).toBe("2026-12-20");
    expect(parseDateInput("5.3.2026")).toBe("2026-03-05");
    for (const value of ["", "2026-02-30", "31.02.2026", "2026-13-01", "2026-00-10", "32.01.2026", "abc", "2026/12/20"]) {
      expect(parseDateInput(value), `значение «${value}»`).toBeNull();
    }
  });
});

describe("Правка и удаление операций Beancount", () => {
  function idAt(index: number): string {
    const block = parseTransactionBlocks(LEDGER)[index];
    if (!block) throw new Error(`Нет блока ${index}`);
    return block.id;
  }

  it("changeTransactionAmount меняет сумму расхода, сохраняя формат, источник и остальные блоки", () => {
    const id = idAt(2);
    const blocks = parseTransactionBlocks(LEDGER);
    const result = changeTransactionAmount(LEDGER, id, 350.555);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.before.raw).toBe(blocks[2]?.transaction.raw);
    expect(result.after.raw).toBe(
      '2026-12-05 * "ИТМО" "Кофе в кампусе"\n  Expenses:Cafe    350.56 RUB\n  Assets:Cash',
    );
    expect(result.after.postings).toEqual([
      { account: "Expenses:Cafe", amount: 350.56, currency: "RUB" },
      { account: "Assets:Cash", amount: null, currency: null },
    ]);
    expect(result.ledger).toContain(result.after.raw);
    expect(result.ledger).not.toContain("Expenses:Cafe    220.00 RUB");
    expect(result.id).toBe(transactionBlockId(result.after.raw));
    expect(result.id).not.toBe(id);

    const others = (ledger: string): string[] =>
      parseTransactions(ledger)
        .filter((tx) => tx.raw !== result.before.raw && tx.raw !== result.after.raw)
        .map((tx) => tx.raw);
    expect(others(result.ledger)).toEqual(others(LEDGER));

    // Старый id после правки не находится, новый — редактируется повторно.
    expect(changeTransactionAmount(result.ledger, id, 100)).toMatchObject({ ok: false, reason: "not_found" });
    const second = changeTransactionAmount(result.ledger, result.id, 300);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.after.postings[0]?.amount).toBe(300);
  });

  it("changeTransactionAmount работает для дохода в обоих форматах и сохраняет знак", () => {
    // В LEDGER сумма дохода стоит на Assets:Bank:Main, а Income:Scholarship — без суммы.
    const income = changeTransactionAmount(LEDGER, idAt(0), 5000);
    expect(income.ok).toBe(true);
    if (income.ok) {
      expect(income.after.raw).toBe(
        '2026-12-01 * "ИТМО" "Стипендия за ноябрь"\n  Assets:Bank:Main    5000.00 RUB\n  Income:Scholarship',
      );
    }

    // Формат, который генерирует бот: сумма с минусом на Income:*.
    const botIncome = '2026-12-25 * "ИТМО" "Стипендия"\n  Income:Scholarship    -4500.00 RUB\n  Assets:Bank:Main\n';
    const botId = parseTransactionBlocks(botIncome)[0]?.id ?? "";
    const changed = changeTransactionAmount(botIncome, botId, 4800);
    expect(changed.ok).toBe(true);
    if (changed.ok) {
      expect(changed.after.raw).toBe(
        '2026-12-25 * "ИТМО" "Стипендия"\n  Income:Scholarship    -4800.00 RUB\n  Assets:Bank:Main',
      );
    }
  });

  it("changeTransactionAmount сохраняет знак возврата и отклоняет некорректные значения", () => {
    const refundId = idAt(3);
    const refund = changeTransactionAmount(LEDGER, refundId, 25);
    expect(refund.ok).toBe(true);
    if (refund.ok) expect(refund.after.raw).toContain("Expenses:Cafe    -25.00 RUB");

    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 2_000_000_000_000]) {
      expect(changeTransactionAmount(LEDGER, refundId, bad)).toMatchObject({ ok: false, reason: "invalid" });
    }
    expect(changeTransactionAmount(LEDGER, "ffffffffffffffff", 10)).toMatchObject({ ok: false, reason: "not_found" });
    const same = changeTransactionAmount(LEDGER, idAt(2), 220);
    expect(same).toMatchObject({ ok: false, reason: "invalid" });
    if (!same.ok) expect(same.error).toContain("220.00");
  });

  it("changeTransactionCategory меняет категорию только на открытый счёт того же раздела", () => {
    const cafeId = idAt(2);
    const changed = changeTransactionCategory(LEDGER, cafeId, "Expenses:Groceries");
    expect(changed.ok).toBe(true);
    if (changed.ok) {
      expect(changed.after.raw).toBe(
        '2026-12-05 * "ИТМО" "Кофе в кампусе"\n  Expenses:Groceries    220.00 RUB\n  Assets:Cash',
      );
      expect(changed.id).toBe(transactionBlockId(changed.after.raw));
    }

    const wrongRoot = changeTransactionCategory(LEDGER, cafeId, "Income:Scholarship");
    expect(wrongRoot).toMatchObject({ ok: false, reason: "invalid" });
    if (!wrongRoot.ok) expect(wrongRoot.error).toContain("Expenses:…");

    const unknown = changeTransactionCategory(LEDGER, cafeId, "Expenses:Unknown");
    expect(unknown).toMatchObject({ ok: false, reason: "invalid" });
    if (!unknown.ok) expect(unknown.error).toContain("не объявлен");

    const same = changeTransactionCategory(LEDGER, cafeId, "Expenses:Cafe");
    expect(same).toMatchObject({ ok: false, reason: "invalid" });
    if (!same.ok) expect(same.error).toContain("уже выбрана");

    expect(changeTransactionCategory(LEDGER, cafeId, "Expenses:bad name")).toMatchObject({ ok: false, reason: "invalid" });
    expect(changeTransactionCategory(LEDGER, "0000000000000000", "Expenses:Cafe")).toMatchObject({
      ok: false,
      reason: "not_found",
    });

    // Доход: минус на Income:* сохраняется.
    const botIncome = '2026-12-25 * "ИТМО" "Стипендия"\n  Income:Scholarship    -4500.00 RUB\n  Assets:Bank:Main\n';
    const botId = parseTransactionBlocks(botIncome)[0]?.id ?? "";
    const income = changeTransactionCategory(botIncome, botId, "Income:Salary");
    expect(income.ok).toBe(true);
    if (income.ok) {
      expect(income.after.raw).toContain("Income:Salary    -4500.00 RUB");
      expect(income.after.raw).toContain("  Assets:Bank:Main");
    }

    // Если в ledger нет open-директив, используется fallback-whitelist.
    const noOpen = '2026-12-05 * "ИТМО" "Кофе"\n  Expenses:Cafe    220.00 RUB\n  Assets:Cash\n';
    const noOpenId = parseTransactionBlocks(noOpen)[0]?.id ?? "";
    const fallback = changeTransactionCategory(noOpen, noOpenId, "Expenses:Transport");
    expect(fallback.ok).toBe(true);
    if (fallback.ok) expect(fallback.after.raw).toContain("Expenses:Transport    220.00 RUB");
  });

  it("changeTransactionCategory отклоняет счёт, уже занятый другой проводкой", () => {
    const transfer = '2026-12-05 * "Перевод" "Себе"\n  Assets:Bank:Savings    1000.00 RUB\n  Assets:Bank:Main\n';
    const ledger = `2020-01-01 open Assets:Bank:Main RUB
2020-01-01 open Assets:Bank:Savings RUB

${transfer}`;
    const id = parseTransactionBlocks(ledger)[0]?.id ?? "";
    const collision = changeTransactionCategory(ledger, id, "Assets:Bank:Main");
    expect(collision).toMatchObject({ ok: false, reason: "invalid" });
    if (!collision.ok) expect(collision.error).toContain("уже используется");
  });

  it("changeTransactionDate меняет дату заголовка и проверяет формат, будущее и неизменность", () => {
    const id = idAt(2);
    const changed = changeTransactionDate(LEDGER, id, "2026-12-20", { maxDate: "2026-12-25" });
    expect(changed.ok).toBe(true);
    if (changed.ok) {
      expect(changed.before.date).toBe("2026-12-05");
      expect(changed.after.date).toBe("2026-12-20");
      expect(changed.after.raw).toBe(
        '2026-12-20 * "ИТМО" "Кофе в кампусе"\n  Expenses:Cafe    220.00 RUB\n  Assets:Cash',
      );
      expect(changed.id).toBe(transactionBlockId(changed.after.raw));
    }

    const future = changeTransactionDate(LEDGER, id, "2026-12-26", { maxDate: "2026-12-25" });
    expect(future).toMatchObject({ ok: false, reason: "invalid" });
    if (!future.ok) expect(future.error).toContain("2026-12-25");
    expect(changeTransactionDate(LEDGER, id, "2026-02-30")).toMatchObject({ ok: false, reason: "invalid" });
    expect(changeTransactionDate(LEDGER, id, "1999-12-31")).toMatchObject({ ok: false, reason: "invalid" });
    expect(changeTransactionDate(LEDGER, id, "2026-12-05")).toMatchObject({ ok: false, reason: "invalid" });
    // Без maxDate будущая дата допустима: границу задаёт вызывающий код.
    expect(changeTransactionDate(LEDGER, id, "2027-01-10").ok).toBe(true);
  });

  it("changeTransactionPayee / changeTransactionNarration правят заголовок и экранируют кавычки", () => {
    const id = idAt(1);
    const payee = changeTransactionPayee(LEDGER, id, 'Кафе "У дома" \\ 24');
    expect(payee.ok).toBe(true);
    if (payee.ok) {
      expect(payee.after.payee).toBe('Кафе "У дома" \\ 24');
      expect(payee.after.narration).toBe('Продукты "на неделю"');
      expect(payee.after.date).toBe("2026-12-03");
      expect(payee.after.raw).toBe(
        '2026-12-03 * "Кафе \\"У дома\\" \\\\ 24" "Продукты \\"на неделю\\""\n  Expenses:Groceries    1280.50 RUB\n  Assets:Bank:Main',
      );
      expect(payee.after.raw).not.toContain('"ВкусВилл"');
      expect(payee.after.postings).toEqual(parseTransactionBlocks(LEDGER)[1]?.transaction.postings);
      expect(parseTransactions(payee.ledger)[1]?.payee).toBe('Кафе "У дома" \\ 24');
    }

    const narration = changeTransactionNarration(LEDGER, id, 'Продукты "на" неделю\nи чай');
    expect(narration.ok).toBe(true);
    if (narration.ok) {
      expect(narration.after.payee).toBe("ВкусВилл");
      expect(narration.after.narration).toBe('Продукты "на" неделю и чай');
      expect(narration.after.raw).toContain('"ВкусВилл" "Продукты \\"на\\" неделю и чай"');
      expect(narration.after.raw.split("\n")).toHaveLength(3);
    }

    expect(changeTransactionPayee(LEDGER, id, "   ")).toMatchObject({ ok: false, reason: "invalid" });
    expect(changeTransactionPayee(LEDGER, id, "ВкусВилл")).toMatchObject({ ok: false, reason: "invalid" });
    expect(changeTransactionNarration(LEDGER, id, "")).toMatchObject({ ok: false, reason: "invalid" });
    expect(changeTransactionNarration(LEDGER, id, 'Продукты "на неделю"')).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });

  it("deleteTransactionBlock удаляет блок, сохраняя остальные строки, комментарии и разделители", () => {
    const blocks = parseTransactionBlocks(LEDGER);
    const cafe = blocks[2];
    if (!cafe) throw new Error("Нет блока кафе");
    const result = deleteTransactionBlock(LEDGER, cafe.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.removed.raw).toBe(cafe.transaction.raw);
    expect(result.removedId).toBe(cafe.id);

    const remaining = parseTransactionBlocks(result.ledger);
    expect(remaining).toHaveLength(4);
    expect(remaining.map((block) => block.transaction.raw)).toEqual(
      blocks.filter((block) => block.id !== cafe.id).map((block) => block.transaction.raw),
    );
    expect(result.ledger).not.toContain("Кофе в кампусе");
    expect(result.ledger).not.toContain("\n\n\n");
    expect(result.ledger.endsWith("\n")).toBe(true);
    expect(result.ledger.startsWith('option "operating_currency" "RUB"')).toBe(true);
    expect(result.ledger).toContain("; комментарий с open Assets:Fake");
    expect(result.ledger).toContain("2020-01-01 open Equity:Opening-Balances RUB");

    // Повторное удаление по старому id — not_found.
    expect(deleteTransactionBlock(result.ledger, cafe.id)).toMatchObject({ ok: false, reason: "not_found" });

    // Удаление последнего блока сохраняет открытые счета и одиночный разделитель.
    const last = remaining[remaining.length - 1];
    if (!last) throw new Error("Нет последнего блока");
    const withoutLast = deleteTransactionBlock(result.ledger, last.id);
    expect(withoutLast.ok).toBe(true);
    if (withoutLast.ok) {
      expect(withoutLast.ledger).not.toContain("Старый чек");
      expect(parseTransactions(withoutLast.ledger)).toHaveLength(3);
      expect(withoutLast.ledger).toContain("open Expenses:Cafe RUB");
      expect(withoutLast.ledger).not.toContain("\n\n\n");
    }

    // Удаление единственной транзакции оставляет директивы open.
    const single = `option "operating_currency" "RUB"

2020-01-01 open Expenses:Cafe RUB
2020-01-01 open Assets:Cash RUB

2026-12-05 * "ИТМО" "Кофе"
  Expenses:Cafe    220.00 RUB
  Assets:Cash
`;
    const singleId = parseTransactionBlocks(single)[0]?.id ?? "";
    const deleted = deleteTransactionBlock(single, singleId);
    expect(deleted.ok).toBe(true);
    if (deleted.ok) {
      expect(parseTransactions(deleted.ledger)).toHaveLength(0);
      expect(deleted.ledger).toContain("open Expenses:Cafe RUB");
      expect(deleted.ledger).toContain("open Assets:Cash RUB");
      expect(deleted.ledger).not.toContain("2026-12-05");
      expect(deleteTransactionBlock(deleted.ledger, singleId)).toMatchObject({ ok: false, reason: "not_found" });
    }
  });

  it("categoryCandidates возвращает счета того же раздела, исключая занятые другими проводками", () => {
    expect(categoryCandidates(LEDGER, idAt(2))).toEqual({
      current: "Expenses:Cafe",
      root: "Expenses",
      accounts: ["Expenses:Cafe", "Expenses:Groceries"],
    });
    expect(categoryCandidates(LEDGER, "0000000000000000")).toBeNull();

    const transferLedger = `2020-01-01 open Assets:Bank:Main RUB
2020-01-01 open Assets:Bank:Savings RUB
2020-01-01 open Assets:Cash RUB

2026-12-05 * "Перевод" "На накопления"
  Assets:Bank:Savings    1000.00 RUB
  Assets:Bank:Main
`;
    const transferId = parseTransactionBlocks(transferLedger)[0]?.id ?? "";
    expect(categoryCandidates(transferLedger, transferId)).toEqual({
      current: "Assets:Bank:Savings",
      root: "Assets",
      accounts: ["Assets:Bank:Savings", "Assets:Cash"],
    });

    // Без open-директив — fallback-whitelist того же раздела.
    const noOpen = '2026-12-05 * "ИТМО" "Кофе"\n  Expenses:Cafe    220.00 RUB\n  Assets:Cash\n';
    const noOpenId = parseTransactionBlocks(noOpen)[0]?.id ?? "";
    expect(categoryCandidates(noOpen, noOpenId)).toEqual({
      current: "Expenses:Cafe",
      root: "Expenses",
      accounts: FALLBACK_ACCOUNTS.filter((account) => account.startsWith("Expenses:")),
    });
  });

  it("правка нормализует BOM/CRLF и не теряет комментарии и директивы", () => {
    const result = changeTransactionAmount(LEDGER, idAt(2), 250);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ledger).toContain('option "operating_currency" "RUB"');
    expect(result.ledger).toContain("; комментарий с open Assets:Fake");
    expect(result.ledger).toContain("2020-01-01 open Equity:Opening-Balances RUB");
    expect(result.ledger).not.toContain("\n\n\n");

    const crlf = `\uFEFF${LEDGER.replace(/\n/g, "\r\n")}`;
    expect(parseTransactionBlocks(crlf).map((block) => block.id)).toEqual(
      parseTransactionBlocks(LEDGER).map((block) => block.id),
    );
    const editedCrlf = changeTransactionAmount(crlf, idAt(2), 250);
    expect(editedCrlf.ok).toBe(true);
    if (editedCrlf.ok) {
      expect(editedCrlf.ledger).not.toContain("\r");
      expect(editedCrlf.after.raw).toBe(result.after.raw);
    }
  });
});
