"use client";

/** SimulatorCharts — recharts parts of the Simulator page,
 *  dynamic()-imported so recharts stays out of first-load JS. */

import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Cell, AreaChart, Area, ReferenceLine,
  PieChart, Pie,
} from "recharts";
import type { TooltipContentProps } from "recharts";
import { formatCurrency } from "@/lib/utils";

// ─── Custom Tooltip ───────────────────────────────────────────────────────────

// Partial: recharts injects active/payload/label at render time when the
// tooltip is passed as an element (<Tooltip content={<ChartTip .../>} />).
interface ChartTipProps extends Partial<TooltipContentProps> {
  currency: string;
}

function ChartTip({ active, payload, label, currency }: ChartTipProps) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-card)] shadow-xl p-3 text-xs min-w-[150px] space-y-1">
      {label !== undefined && (
        <p className="font-semibold text-[var(--color-foreground)] border-b border-[var(--color-border)] pb-1 mb-1">{label}</p>
      )}
      {payload.map((p) => {
        const v = p.value;
        const valueText = typeof v === "number" ? formatCurrency(v, currency) : String(v ?? "");
        return (
          <div key={p.name} className="flex items-center justify-between gap-4">
            <span className="flex items-center gap-1.5 text-[var(--color-muted-foreground)]">
              <span className="h-2 w-2 rounded-full" style={{ background: p.color }} />
              {p.name}
            </span>
            <span className="font-semibold tabular-nums text-[var(--color-foreground)]">
              {valueText}
            </span>
          </div>
        );
      })}
    </div>
  );
}


export function CostPie({ costSlices, currency }: {
  costSlices: { name: string; value: number; color: string }[];
  currency: string;
}) {
  return (
    <ResponsiveContainer width={160} height={160}>
      <PieChart>
        <Pie data={costSlices} cx="50%" cy="50%" innerRadius={44} outerRadius={68}
          dataKey="value" paddingAngle={2} strokeWidth={0}>
          {costSlices.map((s, i) => <Cell key={i} fill={s.color} />)}
        </Pie>
        <Tooltip
          formatter={(v: unknown) => [formatCurrency(v as number, currency), ""]}
          contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: 8, fontSize: 11 }}
        />
      </PieChart>
    </ResponsiveContainer>
  );
}

export function ScaleChart({ scaleData, currency }: {
  scaleData: { qty: number; revenue: number; profit: number }[];
  currency: string;
}) {
  return (
    <ResponsiveContainer width="100%" height={180}>
      <AreaChart data={scaleData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="gSimRev"  x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"   stopColor="#3b82f6" stopOpacity={0.15} />
            <stop offset="100%" stopColor="#3b82f6" stopOpacity={0} />
          </linearGradient>
          <linearGradient id="gSimProf" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"   stopColor="#22c55e" stopOpacity={0.2} />
            <stop offset="100%" stopColor="#22c55e" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
        <XAxis dataKey="qty" tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
          tickLine={false} axisLine={false}
          tickFormatter={(v) => v >= 1000 ? `${(v/1000).toFixed(0)}k` : v} />
        <YAxis tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false}
          tickFormatter={(v) => v >= 1000 ? `${(v/1000).toFixed(0)}k` : v} width={40} />
        <Tooltip content={<ChartTip currency={currency} />} />
        <ReferenceLine y={0} stroke="var(--color-border)" strokeDasharray="4 2" />
        <Area type="monotone" name="Revenue" dataKey="revenue" stroke="#3b82f6" strokeWidth={1.5} fill="url(#gSimRev)"  dot={false} />
        <Area type="monotone" name="Profit"  dataKey="profit"  stroke="#22c55e" strokeWidth={2}   fill="url(#gSimProf)" dot={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function SensitivityChart({ sensitivityData, currency }: {
  sensitivityData: { label: string; price: number; profit: number; margin: number }[];
  currency: string;
}) {
  return (
    <ResponsiveContainer width="100%" height={180}>
      <BarChart data={sensitivityData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
        <XAxis dataKey="label" tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} />
        <YAxis tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false}
          tickFormatter={(v) => formatCurrency(v, currency)} width={52} />
        <ReferenceLine y={0} stroke="var(--color-border)" />
        <Tooltip
          formatter={(v: unknown, n: unknown) => [formatCurrency(v as number, currency), n as string]}
          contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: 8, fontSize: 11 }}
        />
        <Bar dataKey="profit" name="Profit / Unit" radius={[3, 3, 0, 0]} maxBarSize={24}>
          {sensitivityData.map((d, i) => (
            <Cell
              key={i}
              fill={d.label === "Base" ? "#3b82f6" : d.profit >= 0 ? "#22c55e" : "#ef4444"}
              fillOpacity={d.label === "Base" ? 1 : 0.75}
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
