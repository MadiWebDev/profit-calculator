import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "etsy-fee-calculator",
  title: "Etsy Fee Calculator",
  shortTitle: "Etsy Fees",
  description:
    "Work out Etsy fees and net profit per sale after the listing fee, 6.5% transaction fee, payment processing, shipping, and product cost.",
  metaDescription:
    "Free Etsy fee calculator. Enter your price, shipping charged, product cost, and shipping cost to see total Etsy fees, net profit, margin %, and break-even price.",
  keywords: [
    "etsy fee calculator",
    "etsy fees calculator",
    "etsy profit calculator",
    "etsy transaction fee calculator",
    "how much does etsy take per sale",
  ],
  icon: "🧶",
  category: "ecommerce",
  relatedSlugs: ["shopify-profit", "profit-margin", "dropshipping-profit"],
  fields: [
    { name: "sellingPrice", label: "Item Price", type: "currency", defaultValue: 35, min: 0, helpText: "The listing price your buyer pays for the item" },
    { name: "shippingCharged", label: "Shipping Charged to Buyer", type: "currency", defaultValue: 5, min: 0, helpText: "Etsy charges its percentage fees on price + shipping charged, so enter 0 if you offer free shipping" },
    { name: "productCost", label: "Product / Materials Cost", type: "currency", defaultValue: 10, min: 0, helpText: "Your cost to make or source one unit, including packaging" },
    { name: "shippingCost", label: "Your Shipping Cost", type: "currency", defaultValue: 5.5, min: 0, helpText: "What you actually pay the carrier to ship one order" },
    { name: "listingFee", label: "Listing Fee ($)", type: "currency", defaultValue: 0.2, min: 0, step: 0.01, helpText: "$0.20 per listing — default — edit to your current rate, verify current fees" },
    { name: "transactionFeePct", label: "Transaction Fee %", type: "percent", defaultValue: 6.5, min: 0, max: 50, step: 0.1, helpText: "Charged on item price + shipping charged — default — edit to your current rate, verify current fees" },
    { name: "paymentProcessingPct", label: "Payment Processing %", type: "percent", defaultValue: 3, min: 0, max: 50, step: 0.1, helpText: "Etsy Payments rate for a US bank account; varies by country — default — edit to your current rate, verify current fees" },
    { name: "paymentProcessingFixed", label: "Payment Processing Fixed Fee ($)", type: "currency", defaultValue: 0.25, min: 0, step: 0.01, helpText: "Per-order fixed part of payment processing — default — edit to your current rate, verify current fees" },
    { name: "regulatoryFeePct", label: "Regulatory Operating Fee % (if your country has one)", type: "percent", defaultValue: 0, min: 0, max: 50, step: 0.1, helpText: "Applies in some countries only; 0 for US sellers — default — edit to your current rate, verify current fees" },
    { name: "offsiteAdsPct", label: "Offsite Ads Fee % (only if this sale came from an Offsite Ad)", type: "percent", defaultValue: 0, min: 0, max: 50, step: 0.1, helpText: "Optional: set to your Offsite Ads rate (commonly 12% or 15%) only for ad-attributed sales — default — edit to your current rate, verify current fees" },
  ],
  outputs: [
    { key: "netProfit", label: "Net Profit per Sale", format: "currency", highlight: true },
    { key: "totalFees", label: "Total Etsy Fees", format: "currency", highlight: true },
    { key: "profitMargin", label: "Profit Margin %", format: "percent", highlight: true, description: "Net profit as a share of price + shipping charged" },
    { key: "breakEvenPrice", label: "Break-Even Item Price", format: "currency", description: "Item price at which profit is $0, keeping shipping charged as entered" },
    { key: "totalRevenue", label: "Price + Shipping Charged", format: "currency" },
    { key: "transactionFeeAmt", label: "Transaction Fee", format: "currency" },
    { key: "paymentProcessingAmt", label: "Payment Processing Fee", format: "currency" },
    { key: "otherFeesAmt", label: "Listing + Regulatory + Offsite Ads Fees", format: "currency" },
  ],
  chartKeys: ["productCost", "shippingCost", "totalFees", "netProfit"],
  compute(v) {
    const totalRevenue = v.sellingPrice + v.shippingCharged;
    const transactionFeeAmt = (totalRevenue * v.transactionFeePct) / 100;
    const paymentProcessingAmt =
      (totalRevenue * v.paymentProcessingPct) / 100 + v.paymentProcessingFixed;
    const otherFeesAmt =
      v.listingFee +
      (totalRevenue * (v.regulatoryFeePct + v.offsiteAdsPct)) / 100;
    const totalFees = transactionFeeAmt + paymentProcessingAmt + otherFeesAmt;
    const netProfit = totalRevenue - v.productCost - v.shippingCost - totalFees;
    const profitMargin = totalRevenue > 0 ? (netProfit / totalRevenue) * 100 : 0;
    // Solve (price + shippingCharged) * (1 - rate) = costs + fixed fees for price.
    const percentRate =
      (v.transactionFeePct +
        v.paymentProcessingPct +
        v.regulatoryFeePct +
        v.offsiteAdsPct) /
      100;
    const fixedFees = v.listingFee + v.paymentProcessingFixed;
    const breakEvenPrice =
      percentRate < 1
        ? Math.max(
            0,
            (v.productCost + v.shippingCost + fixedFees) / (1 - percentRate) -
              v.shippingCharged,
          )
        : 0;
    return {
      netProfit,
      totalFees,
      profitMargin,
      breakEvenPrice,
      totalRevenue,
      transactionFeeAmt,
      paymentProcessingAmt,
      otherFeesAmt,
      productCost: v.productCost,
      shippingCost: v.shippingCost,
    };
  },
  seoContent: {
    intro:
      "This free Etsy fee calculator shows what Etsy takes from one sale and what you actually keep: enter your item price, the shipping you charge the buyer, your product cost, and your real shipping cost, and it totals the listing fee, transaction fee, and payment processing fee, then gives your net profit, margin %, and break-even item price. The calculator is free to use now. Automatic Etsy store sync in GetProfitCalc is Upcoming — it is not live yet — but you can import your orders by CSV today (Shopify and WooCommerce connect directly today). Fee defaults below are editable starting points noted in December 2026; Etsy can change its fees and rates vary by country, so verify current fees in your Etsy shop before pricing.",
    howToSteps: [
      "Enter your **item price** and the **shipping you charge the buyer** (enter 0 shipping charged if you offer free shipping — Etsy's percentage fees apply to price + shipping charged either way).",
      "Add your **product or materials cost** per unit, including packaging.",
      "Enter **your shipping cost** — what the carrier actually charges you, which is often different from what you charge the buyer.",
      "Check the **fee fields**: listing fee, transaction fee %, and payment processing % + fixed fee come pre-filled with editable defaults — change them if your country or current rates differ.",
      "If your country has a **regulatory operating fee**, enter it; otherwise leave it at 0.",
      "Only if this sale came through an **Offsite Ad**, set the Offsite Ads % to your rate; leave it at 0 for ordinary sales.",
      "Read your total Etsy fees, net profit per sale, margin %, and the break-even item price you must stay above.",
    ],
    formula:
      "Price + shipping charged = Item price + Shipping charged to buyer\nTransaction fee = (Price + shipping charged) × Transaction fee %\nPayment processing = (Price + shipping charged) × Processing % + Fixed fee\nTotal Etsy fees = Listing fee + Transaction fee + Payment processing + Regulatory fee + Offsite Ads fee\nNet profit = Price + shipping charged − Product cost − Your shipping cost − Total Etsy fees\nMargin % = (Net profit ÷ (Price + shipping charged)) × 100\nBreak-even item price = (Product cost + Shipping cost + Fixed fees) ÷ (1 − total percentage-fee rate) − Shipping charged",
    workedExample:
      "You sell a handmade item for $35 and charge $5 shipping, so the buyer pays $40 before tax. Your materials cost $10 and the shipping label costs you $5.50. Using the default fees ($0.20 listing, 6.5% transaction, 3% + $0.25 payment processing, no regulatory or Offsite Ads fee):\n\nTransaction fee = $40 × 6.5% = $2.60\nPayment processing = $40 × 3% + $0.25 = $1.45\nTotal Etsy fees = $0.20 + $2.60 + $1.45 = $4.25\nNet profit = $40 − $10 − $5.50 − $4.25 = $20.25\nMargin = ($20.25 ÷ $40) × 100 = 50.6%\nBreak-even item price = $12.62 (at that price, with $5 shipping charged, profit is $0)",
    faqs: [
      {
        q: "How much does Etsy take from a sale?",
        a: "With the default rates in this calculator — a $0.20 listing fee, a 6.5% transaction fee on item price + shipping charged, and payment processing of 3% + $0.25 for a US bank account — Etsy takes about 9.5% of price + shipping charged, plus $0.45 in fixed fees, before any regulatory or Offsite Ads fee. Rates vary by country and can change, so verify current fees in your shop and edit the fields to match.",
      },
      {
        q: "Does Etsy charge fees on shipping?",
        a: "Yes. The transaction fee and payment processing percentage are calculated on the item price plus the shipping you charge the buyer, so charging $5 shipping adds fees on that $5 too. That is why this calculator asks for shipping charged separately from your actual shipping cost.",
      },
      {
        q: "What is the Etsy listing fee and when do I pay it?",
        a: "The listing fee default here is $0.20 per listing. It is charged when you publish or renew a listing, and again for additional quantities sold from a multi-quantity listing. This calculator counts one $0.20 listing fee per sale as a simple per-sale estimate — edit the field if you spread listing costs differently.",
      },
      {
        q: "When does the Offsite Ads fee apply?",
        a: "Only when Etsy attributes a sale to an Offsite Ad. The rate is commonly 12% or 15% depending on your shop's sales history. Leave the Offsite Ads field at 0 for a normal sale, and set it to your rate to see what an ad-attributed sale would leave you.",
      },
      {
        q: "Why is my payment processing fee different from 3% + $0.25?",
        a: "Payment processing rates depend on the country of your bank account, and some countries also have a regulatory operating fee. The 3% + $0.25 default is the US rate; edit the processing and regulatory fields to your country's current rates.",
      },
      {
        q: "Can GetProfitCalc track my Etsy shop automatically?",
        a: "Not yet. Etsy store sync is Upcoming in GetProfitCalc and is not live today. Right now you can import Etsy orders by CSV, and Shopify and WooCommerce stores connect directly. This calculator is free to use in the meantime.",
      },
    ],
  },
};

export default config;
