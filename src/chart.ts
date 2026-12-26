/**
 * Генерация URL диаграммы расходов через QuickChart (Chart.js v4).
 * Никакого Python/matplotlib: QuickChart возвращает PNG по GET-ссылке,
 * Telegram сам загружает картинку по этой ссылке.
 */
import type { MonthlyStats } from "./types";
import { formatMonthLabel, roundMoney } from "./utils";

const BAR_COLORS = [
  "#4F7CF7",
  "#28B8A8",
  "#F5A623",
  "#E85D75",
  "#8E6CEF",
  "#36A2EB",
  "#6FBF73",
  "#D97706",
  "#64748B",
  "#DB2777",
];

export function buildExpenseChartUrl(stats: MonthlyStats, width = 800): string | null {
  const categories = stats.categories.filter((category) => category.total > 0);
  if (categories.length === 0) return null;

  const height = Math.min(760, Math.max(380, 150 + categories.length * 52));
  const config = {
    type: "bar",
    data: {
      labels: categories.map((category) => category.label),
      datasets: [
        {
          label: `Расходы, ${stats.currency}`,
          data: categories.map((category) => roundMoney(category.total)),
          backgroundColor: categories.map((_, index) => BAR_COLORS[index % BAR_COLORS.length]),
          borderRadius: 6,
          barPercentage: 0.72,
          categoryPercentage: 0.78,
        },
      ],
    },
    options: {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      layout: { padding: { top: 8, right: 24, bottom: 8, left: 8 } },
      plugins: {
        legend: { display: false },
        title: {
          display: true,
          text: `Расходы за ${formatMonthLabel(stats.month)}`,
          font: { size: 18, weight: "bold" },
          color: "#0F172A",
          padding: { bottom: 16 },
        },
      },
      scales: {
        x: {
          beginAtZero: true,
          grid: { color: "#E2E8F0" },
          ticks: { color: "#475569", font: { size: 12 } },
        },
        y: {
          grid: { display: false },
          ticks: { color: "#0F172A", font: { size: 13 } },
        },
      },
    },
  };

  const params = new URLSearchParams({
    chart: JSON.stringify(config),
    width: String(width),
    height: String(height),
    backgroundColor: "white",
    version: "4",
    format: "png",
    devicePixelRatio: "1",
  });
  return `https://quickchart.io/chart?${params.toString()}`;
}
