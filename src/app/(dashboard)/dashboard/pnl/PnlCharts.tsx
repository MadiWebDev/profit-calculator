"use client";

/** PnlCharts — recharts parts of the P&L page, dynamic()-imported by
 *  PnlClient so recharts stays out of first-load JS. */

import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid,
  Tooltip, Legend, ResponsiveContainer,
} from "recharts";
import { useCurrency } from "@/components/dashboard/CurrencyContext";

const formatMonth = (m: string) =>
  new Date(m + "-01").toLocaleDateString("en-US", { month: "short", year: "2-digit" });

export function MonthlyChart({ monthlyChart }: {
  monthlyChart: { month: string; revenue: number; cogs: number; opex: number; netProfit: number }[];
}) {
  const { formatMoney, baseCurrency } = useCurrency();
  return (
    <ResponsiveContainer width="100%" height={260}>
      <BarChart data={monthlyChart} margin={{ top: 5, right: 20, left: 0, bottom: 5 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
        <XAxis dataKey="month" tickFormatter={formatMonth} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} />
        <YAxis tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickFormatter={(v) => `${(v / 1000).toFixed(0)}k`} />
        <Tooltip
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          formatter={((v: number, name: string) => [formatMoney(v, baseCurrency), name]) as any}
          contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: 8, fontSize: 12 }}
        />
        <Legend formatter={(v) => <span style={{ fontSize: 12, color: "var(--color-muted-foreground)" }}>{v}</span>} />
        <Bar dataKey="revenue"   name="Revenue"    fill="#3b82f6" radius={[3, 3, 0, 0]} />
        <Bar dataKey="cogs"      name="COGS"       fill="#ef4444" radius={[3, 3, 0, 0]} />
        <Bar dataKey="opex"      name="Op. Expenses" fill="#f97316" radius={[3, 3, 0, 0]} />
        <Bar dataKey="netProfit" name="Net Profit" fill="#22c55e" radius={[3, 3, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}
