import type { CalculatorConfig } from "@/types/calculator";

// Intent: converting between margin % and markup % for a single product
// (cost + price, or cost + target margin). Deliberately distinct from
// profit-margin (a whole business period: gross/operating/net margin) and
// retail-markup (setting a shelf price from a target markup, with sales
// tax and monthly units). This page answers "what margin is this markup,
// and what price hits my target margin?" — nothing else.
const config: CalculatorConfig = {
  slug: "margin-vs-markup-calculator",
  title: "Margin vs Markup Calculator",
  shortTitle: "Margin vs Markup",
  description: "Convert between profit margin % and markup % for any product: enter cost and price to see both, or enter a target margin to get the price that achieves it.",
  metaDescription: "Free margin vs markup calculator. Margin is profit as a share of price, markup is profit as a share of cost — a 50% margin equals a 100% markup. Convert either way and find the price for a target margin.",
  keywords: ["margin vs markup calculator", "margin markup converter", "convert margin to markup", "convert markup to margin", "target margin price calculator"],
  icon: "⚖️",
  category: "general",
  relatedSlugs: ["profit-margin", "retail-markup", "shopify-profit"],
  fields: [
    { name: "cost", label: "Cost per Unit", type: "currency", defaultValue: 50, min: 0, helpText: "What one unit costs you (product / landed cost)" },
    { name: "price", label: "Selling Price per Unit", type: "currency", defaultValue: 100, min: 0, helpText: "What the customer pays, before tax" },
    { name: "targetMarginPct", label: "Target Margin %", type: "percent", defaultValue: 40, min: 0, max: 99.9, step: 0.1, helpText: "Used only for the target-price outputs below" },
  ],
  outputs: [
    { key: "grossProfit", label: "Gross Profit per Unit", format: "currency", highlight: true, description: "Price − cost" },
    { key: "marginPct", label: "Margin %", format: "percent", highlight: true, description: "Profit as % of selling price" },
    { key: "markupPct", label: "Markup %", format: "percent", highlight: true, description: "Profit as % of cost" },
    { key: "targetPrice", label: "Price for Target Margin", format: "currency", highlight: true, description: "Cost ÷ (1 − target margin)" },
    { key: "targetMarkupPct", label: "Markup % at Target Margin", format: "percent", description: "The markup that equals your target margin" },
    { key: "targetProfit", label: "Profit per Unit at Target Price", format: "currency" },
  ],
  chartKeys: ["cost", "grossProfit"],
  compute(v) {
    const grossProfit = v.price - v.cost;
    // Margin is undefined at a zero price and markup at a zero cost;
    // report 0 rather than Infinity/NaN (see FAQ).
    const marginPct = v.price > 0 ? (grossProfit / v.price) * 100 : 0;
    const markupPct = v.cost > 0 ? (grossProfit / v.cost) * 100 : 0;
    // A margin of 100% or more would need an infinite price; guard it.
    const target = v.targetMarginPct / 100;
    const targetPrice = target < 1 ? v.cost / (1 - target) : 0;
    const targetProfit = targetPrice - v.cost;
    const targetMarkupPct = v.cost > 0 && target < 1 ? (targetProfit / v.cost) * 100 : 0;
    return { grossProfit, marginPct, markupPct, targetPrice, targetMarkupPct, targetProfit, cost: v.cost };
  },
  seoContent: {
    intro: `Margin and markup describe the same profit with different denominators: margin is profit as a percentage of the selling price, markup is profit as a percentage of the cost. That one difference is why the numbers never match — a 50% margin is a 100% markup, and a 50% markup is only a 33.3% margin. This calculator shows both for your cost and price, and works backwards from a target margin to the price (and markup) that achieves it. If you want gross and net margin for a whole business period, use the profit margin calculator instead; if you are setting a retail shelf price from a target markup with tax and monthly volume, use the retail markup calculator.`,
    howToSteps: [
      "Enter your **cost per unit** — the product or landed cost of one item.",
      "Enter your **selling price per unit**, before tax.",
      "Read **margin %** (profit ÷ price) and **markup %** (profit ÷ cost) side by side.",
      "Enter a **target margin %** to see the price that hits it, and the markup that price represents.",
      "Compare: if the target price is above your current price, your current margin is below target — by exactly the gap shown.",
    ],
    formula: `Gross Profit = Price − Cost\nMargin % = (Gross Profit ÷ Price) × 100\nMarkup % = (Gross Profit ÷ Cost) × 100\n\nConvert margin → markup:  Markup % = Margin % ÷ (100 − Margin %)\nConvert markup → margin:  Margin % = Markup % ÷ (100 + Markup %)\n\nPrice for a target margin = Cost ÷ (1 − Target Margin %)`,
    workedExample: `Cost: $50. Price: $100.\n\nGross Profit = $100 − $50 = $50\nMargin = $50 ÷ $100 = 50%\nMarkup = $50 ÷ $50 = 100%\n\nSame $50 profit, two percentages — because margin divides by price and markup divides by cost.\n\nTarget margin 40% on the same $50 cost:\nPrice = $50 ÷ (1 − 40%) = $50 ÷ 0.6 = $83.33\nProfit = $83.33 − $50 = $33.33, and markup = $33.33 ÷ $50 = 66.7%\n\nMargin → markup conversion table:\n10% margin = 11.1% markup\n20% margin = 25% markup\n25% margin = 33.3% markup\n33.3% margin = 50% markup\n40% margin = 66.7% markup\n50% margin = 100% markup\n60% margin = 150% markup\n75% margin = 300% markup`,
    faqs: [
      { q: "What is the difference between margin and markup?", a: "Margin is profit as a percentage of the selling price: (Price − Cost) ÷ Price. Markup is profit as a percentage of the cost: (Price − Cost) ÷ Cost. The profit is identical; only the denominator changes, which is why markup is always the larger percentage whenever profit is positive." },
      { q: "Is a 50% margin the same as a 50% markup?", a: "No — this is the most common pricing mistake. A 50% margin equals a 100% markup (cost $50, price $100). A 50% markup equals only a 33.3% margin (cost $50, price $75). Pricing for a '50% margin' by adding 50% to cost leaves you 16.7 points short." },
      { q: "How do I convert margin to markup?", a: "Markup % = Margin % ÷ (100 − Margin %). Examples: 20% margin = 25% markup, 40% margin = 66.7% markup, 50% margin = 100% markup, 60% margin = 150% markup, 75% margin = 300% markup. Margin can never reach 100% (that would need a zero cost), while markup has no ceiling." },
      { q: "How do I convert markup to margin?", a: "Margin % = Markup % ÷ (100 + Markup %). Examples: 25% markup = 20% margin, 50% markup = 33.3% margin, 100% markup = 50% margin, 200% markup = 66.7% margin. Doubling your cost (100% markup, 'keystone' pricing) always gives exactly a 50% margin." },
      { q: "What price gives me a target margin?", a: "Price = Cost ÷ (1 − Target Margin). For a $50 cost and a 40% target margin: $50 ÷ 0.6 = $83.33. Note this is not cost plus 40% ($70), which would give only a 28.6% margin. Enter your target margin above and the calculator shows the price and its equivalent markup." },
      { q: "Which should I use, margin or markup?", a: "Use margin when judging profitability, comparing products, or reading financial reports — it shows what share of each sales dollar you keep. Use markup when setting prices from cost, since it starts from the number you know first. Just never compare one against the other as if they were the same scale." },
      { q: "Does this margin include fees, shipping, and ad spend?", a: "No. This is gross margin on product cost alone. Payment fees, shipping, refunds, and advertising come out of that gross profit before it is truly yours — which is why GetProfitCalc tracks net profit per order after every cost, and why the profit margin calculator separates gross, operating, and net margin for a whole period." },
      { q: "What happens if price is below cost, or cost is zero?", a: "Selling below cost gives negative margin and markup, shown as-is so a loss is visible. A zero price makes margin undefined and a zero cost makes markup undefined; the calculator reports 0 for the undefined figure rather than an infinite percentage." },
    ],
  },
};

export default config;
