import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "break-even-roas-calculator",
  title: "Break-Even ROAS Calculator",
  shortTitle: "Break-Even ROAS",
  description:
    "Find the minimum ROAS you need to avoid losing money, plus the maximum CPA and CPC you can afford, from your price, product cost, shipping, and fees.",
  metaDescription:
    "Free break-even ROAS calculator. Enter your selling price, product cost, shipping, and fees to find your minimum profitable ROAS, maximum CPA, and maximum CPC.",
  keywords: [
    "break even roas calculator",
    "break-even roas formula",
    "minimum roas calculator",
    "maximum cpa calculator",
    "maximum cpc calculator",
    "roas break even point",
  ],
  icon: "🎯",
  category: "advertising",
  relatedSlugs: ["meta-ads-roas", "google-ads-roi", "profit-margin"],
  fields: [
    { name: "sellingPrice", label: "Selling Price / Average Order Value", type: "currency", defaultValue: 50, min: 0, helpText: "What a customer pays per order, before any ad cost" },
    { name: "productCost", label: "Product Cost per Order", type: "currency", defaultValue: 20, min: 0, helpText: "Cost of goods for one order" },
    { name: "shippingCost", label: "Shipping & Packaging per Order", type: "currency", defaultValue: 5, min: 0, helpText: "What delivery and packaging cost you per order" },
    { name: "feePercent", label: "Platform / Payment Fee %", type: "percent", defaultValue: 3, min: 0, max: 100, helpText: "Example only — edit to your platform and payment fees, and verify current fees" },
    { name: "otherCostPerOrder", label: "Other Costs per Order", type: "currency", defaultValue: 1.5, min: 0, helpText: "Returns allowance, transaction fixed fees, etc." },
    { name: "conversionRate", label: "Landing Page Conversion Rate %", type: "percent", defaultValue: 2, min: 0, max: 100, helpText: "Orders ÷ clicks × 100 — used for maximum CPC" },
  ],
  outputs: [
    { key: "breakEvenRoas", label: "Break-Even ROAS", format: "multiplier", highlight: true, description: "Minimum revenue per $1 of ad spend to not lose money" },
    { key: "maxCpa", label: "Maximum CPA", format: "currency", highlight: true, description: "Most you can pay to acquire one order" },
    { key: "maxCpc", label: "Maximum CPC", format: "currency", highlight: true, description: "Most you can pay per click at your conversion rate" },
    { key: "grossProfitPerOrder", label: "Profit per Order Before Ads", format: "currency" },
    { key: "grossMargin", label: "Margin Before Ads %", format: "percent" },
    { key: "feeAmount", label: "Platform / Payment Fees per Order", format: "currency" },
  ],
  chartKeys: ["productCost", "shippingCost", "feeAmount", "otherCostPerOrder", "grossProfitPerOrder"],
  compute(v) {
    const feePercent = Math.min(100, Math.max(0, v.feePercent));
    const conversionRate = Math.min(100, Math.max(0, v.conversionRate));
    const feeAmount = (v.sellingPrice * feePercent) / 100;
    const grossProfitPerOrder =
      v.sellingPrice - v.productCost - v.shippingCost - feeAmount - v.otherCostPerOrder;
    const grossMargin =
      v.sellingPrice > 0 ? (grossProfitPerOrder / v.sellingPrice) * 100 : 0;
    // No positive margin means no ROAS can break even; 0 signals that
    // instead of a misleading multiplier.
    const breakEvenRoas =
      grossProfitPerOrder > 0 ? v.sellingPrice / grossProfitPerOrder : 0;
    const maxCpa = grossProfitPerOrder;
    const maxCpc = (grossProfitPerOrder * conversionRate) / 100;
    return {
      breakEvenRoas,
      maxCpa,
      maxCpc,
      grossProfitPerOrder,
      grossMargin,
      feeAmount,
      productCost: v.productCost,
      shippingCost: v.shippingCost,
      otherCostPerOrder: v.otherCostPerOrder,
    };
  },
  seoContent: {
    intro:
      "Break-even ROAS is the minimum return on ad spend at which an order makes exactly zero profit: selling price divided by your profit per order before ad spend. Any campaign ROAS above it makes money and any ROAS below it loses money, no matter how good the ROAS looks in the ad platform. This calculator works backwards from your margin and fees — unlike a campaign ROAS report, which measures a campaign that already ran — to give you the break-even ROAS, the maximum CPA (cost per acquisition) you can afford, and the maximum CPC (cost per click) at your conversion rate, before you spend anything.",
    howToSteps: [
      "Enter your **selling price** (or average order value) — what one order brings in.",
      "Enter your **product cost per order** and **shipping & packaging cost**.",
      "Set the **platform / payment fee %** — the default is an example; edit it to your fees and verify current fees with your platform.",
      "Add any **other costs per order**, such as a returns allowance or fixed transaction fees.",
      "Enter your **landing page conversion rate %** (orders ÷ clicks × 100) to get your maximum CPC.",
      "Compare your campaign ROAS against the **break-even ROAS**: above it you profit, below it you lose. Keep CPA at or under the **maximum CPA**.",
    ],
    formula:
      "Profit per Order Before Ads = Selling Price − Product Cost − Shipping − (Selling Price × Fee %) − Other Costs\n\nBreak-Even ROAS = Selling Price ÷ Profit per Order Before Ads\n\nMaximum CPA = Profit per Order Before Ads\n\nMaximum CPC = Maximum CPA × Conversion Rate %",
    workedExample:
      "Selling price: $50. Product cost: $20. Shipping: $5. Fees: 3% of $50 = $1.50. Other costs: $1.50. Conversion rate: 2%.\n\nProfit before ads = $50 − $20 − $5 − $1.50 − $1.50 = $22.00\nMargin before ads = $22 ÷ $50 = 44%\nBreak-Even ROAS = $50 ÷ $22 = 2.27x\nMaximum CPA = $22.00\nMaximum CPC = $22 × 2% = $0.44",
    faqs: [
      {
        q: "How do I calculate break-even ROAS?",
        a: "Divide your selling price (or average order value) by your profit per order before ad spend: Break-Even ROAS = Selling Price ÷ (Selling Price − Product Cost − Shipping − Fees − Other Costs). For a $50 product with $22 of profit before ads, break-even ROAS is $50 ÷ $22 = 2.27x.",
      },
      {
        q: "What is a good ROAS?",
        a: "There is no universal good ROAS — it depends entirely on your margin. A campaign at 3x ROAS is profitable if your break-even ROAS is 2.27x, and losing money if your break-even ROAS is 4x. Judge every campaign against your own break-even ROAS, with headroom above it for fixed costs like rent, salaries, and software, which this per-order calculation does not include.",
      },
      {
        q: "What is the difference between break-even ROAS and campaign ROAS?",
        a: "Campaign ROAS measures what already happened: revenue divided by ad spend. Break-even ROAS is a target worked out from your costs before you spend: the minimum campaign ROAS that avoids a loss. This calculator finds the target; our Meta Ads ROAS calculator measures a finished campaign against it.",
      },
      {
        q: "How do maximum CPA and maximum CPC relate to break-even ROAS?",
        a: "They are the same limit expressed three ways. Maximum CPA is your profit per order before ads — pay more than that to acquire an order and you lose money. Maximum CPC is maximum CPA multiplied by your conversion rate, because only that fraction of clicks become orders. At a $22 maximum CPA and a 2% conversion rate, you can pay at most $0.44 per click.",
      },
      {
        q: "Why does the calculator show a break-even ROAS of 0?",
        a: "A break-even ROAS of 0 means your profit per order before ads is zero or negative, so no ROAS can make the order profitable — you lose money on every sale before advertising. Raise the price or cut product, shipping, or fee costs until profit before ads is positive, then the break-even ROAS becomes meaningful.",
      },
      {
        q: "Should I include fixed costs in break-even ROAS?",
        a: "This calculator covers per-order variable costs only. To cover fixed costs too, add a per-order share of them (monthly fixed costs ÷ expected monthly orders) to Other Costs per Order. That raises your break-even ROAS to the level that covers the whole business, not just each order.",
      },
    ],
  },
};

export default config;
