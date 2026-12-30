import type { CalculatorConfig } from "@/types/calculator";

const config: CalculatorConfig = {
  slug: "tiktok-shop-fee-calculator",
  title: "TikTok Shop Fee Calculator",
  shortTitle: "TikTok Shop Fees",
  description:
    "Calculate TikTok Shop referral fees, affiliate commission, and net profit per order after product and shipping costs.",
  metaDescription:
    "Free TikTok Shop fee calculator. Enter your price, shipping charged, product cost, referral fee %, and affiliate % to see total fees, net profit, margin %, and break-even price.",
  keywords: [
    "tiktok shop fee calculator",
    "tiktok shop fees calculator",
    "tiktok shop commission calculator",
    "tiktok shop profit calculator",
    "tiktok shop referral fee",
  ],
  icon: "🎵",
  category: "ecommerce",
  relatedSlugs: ["meta-ads-roas", "shopify-profit", "profit-margin"],
  fields: [
    { name: "sellingPrice", label: "Item Price", type: "currency", defaultValue: 30, min: 0, helpText: "The price your buyer pays for the item after your discounts" },
    { name: "shippingCharged", label: "Shipping Charged to Buyer", type: "currency", defaultValue: 4, min: 0, helpText: "The referral fee applies to price + shipping charged, so enter 0 if the buyer pays no shipping" },
    { name: "productCost", label: "Product Cost", type: "currency", defaultValue: 9, min: 0, helpText: "Your cost to source or make one unit, including packaging" },
    { name: "shippingCost", label: "Your Shipping Cost", type: "currency", defaultValue: 5, min: 0, helpText: "What you actually pay to ship one order" },
    { name: "referralFeePct", label: "Referral / Commission Fee %", type: "percent", defaultValue: 6, min: 0, max: 50, step: 0.1, helpText: "TikTok Shop's commission; the rate varies by country and category — default — edit to your current rate, verify current fees" },
    { name: "affiliateCommissionPct", label: "Affiliate / Creator Commission % (optional)", type: "percent", defaultValue: 0, min: 0, max: 80, step: 0.5, helpText: "Optional commission you offer creators, charged on sales they drive — default — edit to your current rate, verify current fees" },
    { name: "shippingSubsidy", label: "Shipping Subsidy You Receive ($)", type: "currency", defaultValue: 0, min: 0, step: 0.01, helpText: "Optional amount TikTok Shop contributes toward your shipping on this order; added back to profit — default — edit to your current rate, verify current fees" },
  ],
  outputs: [
    { key: "netProfit", label: "Net Profit per Order", format: "currency", highlight: true },
    { key: "totalFees", label: "Total TikTok Shop Fees", format: "currency", highlight: true, description: "Referral fee + affiliate commission" },
    { key: "profitMargin", label: "Profit Margin %", format: "percent", highlight: true, description: "Net profit as a share of price + shipping charged" },
    { key: "breakEvenPrice", label: "Break-Even Item Price", format: "currency", description: "Item price at which profit is $0, keeping shipping charged and subsidy as entered" },
    { key: "totalRevenue", label: "Price + Shipping Charged", format: "currency" },
    { key: "referralFeeAmt", label: "Referral / Commission Fee", format: "currency" },
    { key: "affiliateFeeAmt", label: "Affiliate Commission", format: "currency" },
  ],
  chartKeys: ["productCost", "shippingCost", "totalFees", "netProfit"],
  compute(v) {
    const totalRevenue = v.sellingPrice + v.shippingCharged;
    const referralFeeAmt = (totalRevenue * v.referralFeePct) / 100;
    const affiliateFeeAmt = (totalRevenue * v.affiliateCommissionPct) / 100;
    const totalFees = referralFeeAmt + affiliateFeeAmt;
    const netProfit =
      totalRevenue -
      v.productCost -
      v.shippingCost -
      totalFees +
      v.shippingSubsidy;
    const profitMargin = totalRevenue > 0 ? (netProfit / totalRevenue) * 100 : 0;
    // Solve (price + shippingCharged) * (1 - rate) + subsidy = costs for price.
    const percentRate = (v.referralFeePct + v.affiliateCommissionPct) / 100;
    const breakEvenPrice =
      percentRate < 1
        ? Math.max(
            0,
            (v.productCost + v.shippingCost - v.shippingSubsidy) /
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
      affiliateFeeAmt,
      productCost: v.productCost,
      shippingCost: v.shippingCost,
    };
  },
  seoContent: {
    intro:
      "This free TikTok Shop fee calculator shows what TikTok Shop takes from one order and what you keep: enter your item price, the shipping you charge the buyer, your product cost, and your real shipping cost, and it applies the referral (commission) fee and any affiliate commission to give your total fees, net profit, margin %, and break-even item price. The calculator is free to use now. Automatic TikTok Shop sync in GetProfitCalc is Upcoming — it is not live yet — but you can import your orders by CSV today (Shopify and WooCommerce connect directly today). Fee defaults below are editable starting points noted in December 2026; TikTok Shop rates vary by country and category and can change, so verify current fees in Seller Center before pricing.",
    howToSteps: [
      "Enter your **item price** after your own discounts, plus the **shipping you charge the buyer** (enter 0 if the buyer pays no shipping — the referral fee applies to price + shipping charged).",
      "Add your **product cost** per unit, including packaging.",
      "Enter **your shipping cost** — what you actually pay to ship one order.",
      "Set the **referral / commission fee %** for your country and category. The pre-filled value is an editable default, not a universal rate.",
      "If creators sell this product for you, enter the **affiliate commission %** you offer them; otherwise leave it at 0.",
      "If TikTok Shop contributes toward your shipping on this order, enter that **shipping subsidy** amount; otherwise leave it at 0.",
      "Read your total TikTok Shop fees, net profit per order, margin %, and the break-even item price you must stay above.",
    ],
    formula:
      "Price + shipping charged = Item price + Shipping charged to buyer\nReferral fee = (Price + shipping charged) × Referral fee %\nAffiliate commission = (Price + shipping charged) × Affiliate commission %\nTotal fees = Referral fee + Affiliate commission\nNet profit = Price + shipping charged − Product cost − Your shipping cost − Total fees + Shipping subsidy\nMargin % = (Net profit ÷ (Price + shipping charged)) × 100\nBreak-even item price = (Product cost + Shipping cost − Shipping subsidy) ÷ (1 − total percentage-fee rate) − Shipping charged",
    workedExample:
      "You sell a product for $30 and the buyer pays $4 shipping, so price + shipping charged is $34 before tax. The product costs you $9 and shipping costs you $5. Using the default 6% referral fee, no affiliate commission, and no shipping subsidy:\n\nReferral fee = $34 × 6% = $2.04\nTotal fees = $2.04\nNet profit = $34 − $9 − $5 − $2.04 = $17.96\nMargin = ($17.96 ÷ $34) × 100 = 52.8%\nBreak-even item price = $10.89 (at that price, with $4 shipping charged, profit is $0)\n\nIf a creator drives the sale at a 10% affiliate commission, add 10% in the affiliate field: fees rise by $3.40 and net profit falls to $14.56.",
    faqs: [
      {
        q: "How much does TikTok Shop take from a sale?",
        a: "TikTok Shop's main charge is the referral fee, a commission percentage on the order (price + shipping charged, before tax in most cases). This calculator starts from a 6% editable default, but the actual rate varies by country and category, and promotions or new-seller terms can change it. Check your rate in Seller Center and edit the field to match.",
      },
      {
        q: "Does the TikTok Shop referral fee apply to shipping?",
        a: "In general the referral fee is calculated on what the customer pays, which includes shipping charged to the buyer. That is why this calculator adds shipping charged to the item price before applying the percentage. If a platform-funded discount applies to your order, your fee base may differ — compare against a real settlement statement.",
      },
      {
        q: "How does affiliate commission affect my profit?",
        a: "Affiliate commission is a percentage you choose to offer creators, charged on the sales they drive, on top of the referral fee. A 10% creator commission on a $34 order costs $3.40, so always price with the commission included if creators are a main sales channel for the product.",
      },
      {
        q: "What is the shipping subsidy field for?",
        a: "Some TikTok Shop programs contribute toward shipping costs on qualifying orders. If you receive such a contribution, enter the per-order amount and it is added back to your profit. Leave it at 0 if no subsidy applies to your orders.",
      },
      {
        q: "Is there a separate payment processing fee on TikTok Shop?",
        a: "No separate payment processing field is included, because the referral fee is TikTok Shop's main per-order commission. If your settlement shows additional per-order charges, you can fold them into the referral percentage to match your actual statement.",
      },
      {
        q: "Can GetProfitCalc track my TikTok Shop automatically?",
        a: "Not yet. TikTok Shop sync is Upcoming in GetProfitCalc and is not live today. Right now you can import TikTok Shop orders by CSV, and Shopify and WooCommerce stores connect directly. This calculator is free to use in the meantime.",
      },
    ],
  },
};

export default config;
