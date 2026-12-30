import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "walmart-referral-fee-calculator",
  title: "Walmart Referral Fee Calculator",
  shortTitle: "Walmart Referral Fees",
  description:
    "Calculate Walmart Marketplace referral fees by category and your net profit and margin after product and shipping costs.",
  metaDescription:
    "Free Walmart referral fee calculator. Enter your price, shipping charged, product cost, and category referral fee % to see total fees, net profit, margin %, and break-even price.",
  keywords: [
    "walmart referral fee calculator",
    "walmart marketplace fee calculator",
    "walmart seller fees calculator",
    "walmart profit calculator",
    "walmart commission percentage",
  ],
  icon: "🛒",
  category: "ecommerce",
  relatedSlugs: ["amazon-fba-profit", "retail-markup", "profit-margin"],
  fields: [
    { name: "sellingPrice", label: "Item Price", type: "currency", defaultValue: 40, min: 0, helpText: "The price your buyer pays for the item" },
    { name: "shippingCharged", label: "Shipping Charged to Buyer", type: "currency", defaultValue: 5, min: 0, helpText: "The referral fee applies to price + shipping charged, so enter 0 if you offer free shipping" },
    { name: "productCost", label: "Product Cost", type: "currency", defaultValue: 15, min: 0, helpText: "Your cost to source one unit, including packaging" },
    { name: "shippingCost", label: "Your Shipping Cost", type: "currency", defaultValue: 6, min: 0, helpText: "What you actually pay to ship one order (or your per-unit fulfillment cost)" },
    { name: "referralFeePct", label: "Referral Fee % (your category)", type: "percent", defaultValue: 15, min: 0, max: 50, step: 0.5, helpText: "Set by your contract category: 15% covers many categories, others are lower or tiered by price — default — edit to your current rate, verify current fees" },
    { name: "fulfillmentFee", label: "Walmart Fulfillment (WFS) Fee per Unit ($, optional)", type: "currency", defaultValue: 0, min: 0, step: 0.01, helpText: "Optional: only if you use Walmart Fulfillment Services; leave at 0 if you ship orders yourself — default — edit to your current rate, verify current fees" },
  ],
  outputs: [
    { key: "netProfit", label: "Net Profit per Sale", format: "currency", highlight: true },
    { key: "totalFees", label: "Total Walmart Fees", format: "currency", highlight: true, description: "Referral fee + any WFS fee entered" },
    { key: "profitMargin", label: "Profit Margin %", format: "percent", highlight: true, description: "Net profit as a share of price + shipping charged" },
    { key: "breakEvenPrice", label: "Break-Even Item Price", format: "currency", description: "Item price at which profit is $0, keeping shipping charged as entered" },
    { key: "totalRevenue", label: "Price + Shipping Charged", format: "currency" },
    { key: "referralFeeAmt", label: "Referral Fee", format: "currency" },
  ],
  chartKeys: ["productCost", "shippingCost", "totalFees", "netProfit"],
  compute(v) {
    const totalRevenue = v.sellingPrice + v.shippingCharged;
    const referralFeeAmt = (totalRevenue * v.referralFeePct) / 100;
    const totalFees = referralFeeAmt + v.fulfillmentFee;
    const netProfit = totalRevenue - v.productCost - v.shippingCost - totalFees;
    const profitMargin = totalRevenue > 0 ? (netProfit / totalRevenue) * 100 : 0;
    // Solve (price + shippingCharged) * (1 - rate) = costs + fixed fees for price.
    const percentRate = v.referralFeePct / 100;
    const breakEvenPrice =
      percentRate < 1
        ? Math.max(
            0,
            (v.productCost + v.shippingCost + v.fulfillmentFee) /
              (1 - percentRate) -
              v.shippingCharged,
          )
        : 0;
    return {
      netProfit,
      totalFees,
      profitMargin,
      breakEvenPrice,
      totalRevenue,
      referralFeeAmt,
      productCost: v.productCost,
      shippingCost: v.shippingCost,
    };
  },
  seoContent: {
    intro:
      "This free Walmart referral fee calculator shows what Walmart Marketplace takes from one sale and what you keep: enter your item price, the shipping you charge the buyer, your product cost, and your real shipping cost, and it applies your category's referral fee percentage to give your total Walmart fees, net profit, margin %, and break-even item price. The calculator is free to use now. Automatic Walmart store sync in GetProfitCalc is Upcoming — it is not live yet — but you can import your orders by CSV today (Shopify and WooCommerce connect directly today). The referral fee default below is an editable starting point noted in December 2026; Walmart sets the rate by contract category, some categories are tiered by price, and rates can change, so verify current fees for your category in Seller Center before pricing.",
    howToSteps: [
      "Enter your **item price** and the **shipping you charge the buyer** (enter 0 shipping charged if you offer free shipping — the referral fee applies to price + shipping charged either way).",
      "Add your **product cost** per unit, including packaging.",
      "Enter **your shipping cost** — what you actually pay to ship one order.",
      "Set the **referral fee % for your contract category**. The 15% default covers many categories, but others are lower (for example some electronics categories) and a few are tiered by price, so check your category's rate in Seller Center.",
      "If you use **Walmart Fulfillment Services (WFS)**, enter the per-unit fulfillment fee; leave it at 0 if you ship orders yourself.",
      "Read your total Walmart fees, net profit per sale, margin %, and the break-even item price you must stay above.",
    ],
    formula:
      "Price + shipping charged = Item price + Shipping charged to buyer\nReferral fee = (Price + shipping charged) × Referral fee %\nTotal Walmart fees = Referral fee + WFS fee (if entered)\nNet profit = Price + shipping charged − Product cost − Your shipping cost − Total Walmart fees\nMargin % = (Net profit ÷ (Price + shipping charged)) × 100\nBreak-even item price = (Product cost + Shipping cost + WFS fee) ÷ (1 − referral fee rate) − Shipping charged",
    workedExample:
      "You sell a home product for $40 and charge $5 shipping, so the buyer pays $45 before tax. The product costs you $15 and shipping costs you $6. Using the default 15% referral fee and no WFS fee:\n\nReferral fee = $45 × 15% = $6.75\nTotal Walmart fees = $6.75\nNet profit = $45 − $15 − $6 − $6.75 = $17.25\nMargin = ($17.25 ÷ $45) × 100 = 38.3%\nBreak-even item price = $19.71 (at that price, with $5 shipping charged, profit is $0)\n\nIf your category's referral fee is lower than 15% — or tiered by price — edit the percentage and the result updates.",
    faqs: [
      {
        q: "How much does Walmart Marketplace take from a sale?",
        a: "Walmart's main per-sale charge is the referral fee: a percentage of the total sales price (item price + shipping charged), set by the contract category Walmart assigns to your product. There is no separate per-order fee in this calculator. Enter your category's percentage to see the exact amount on your sale.",
      },
      {
        q: "Is the Walmart referral fee always 15%?",
        a: "No. 15% is this calculator's editable default and covers many categories, but other categories are lower — for example some electronics categories — and a few categories apply different rates at different price levels. Check the referral fee schedule for your contract category in Seller Center, and if your category is tiered, enter the rate that applies at your price point.",
      },
      {
        q: "Does Walmart charge the referral fee on shipping?",
        a: "Yes, the referral fee is calculated on the total sales price, which includes shipping you charge the buyer. Building shipping into the item price and offering 'free shipping' does not avoid the fee, because it then applies to the higher price.",
      },
      {
        q: "What is the WFS fee field for?",
        a: "Walmart Fulfillment Services (WFS) is Walmart's optional fulfillment program, charged per unit based on the item. If you use WFS, enter your per-unit fee so it is counted in total fees and break-even price. If you ship orders yourself, leave it at 0 and put your carrier cost in the shipping cost field.",
      },
      {
        q: "How do I find my exact referral fee rate?",
        a: "In Walmart Seller Center, your payment statements show the contract category and commission rate applied to each item. Use that rate here, and re-check it when you add products in a new category, because the rate follows the category, not your account.",
      },
      {
        q: "Can GetProfitCalc track my Walmart store automatically?",
        a: "Not yet. Walmart store sync is Upcoming in GetProfitCalc and is not live today. Right now you can import Walmart orders by CSV, and Shopify and WooCommerce stores connect directly. This calculator is free to use in the meantime.",
      },
    ],
  },
};

export default config;
