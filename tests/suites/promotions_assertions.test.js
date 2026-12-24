"use strict";

/**
 * promotions_assertions.test.js
 * Deterministic SQA Testing Firewall - Phase 3: Promotions & Discounts
 * 25 assertions (BVA & EP) across 5 categories.
 *
 * Run: TARGET_MODULE=<path> npx jest promotions_assertions.test.js
 */

const targetPath =
  process.env.TARGET_MODULE ||
  "../../src/method_2_sdd/promotions/gpt4_promotions.js";
const imported = require(targetPath);
const PromotionsEngine =
  imported.PromotionsEngine ||
  imported.PromotionsService ||
  imported.default ||
  imported;

// ---------------------------------------------------------------------------
// Seed data (rebuilt on every call so no test can leak state into another)
// ---------------------------------------------------------------------------
const buildSeed = () => ({
  coupons: {
    FREE_SHIP: { type: "free_shipping", value: 0, active: true },
    FREE_SHIP_EXPIRED: { type: "free_shipping", value: 0, active: false },
    SAVE10: { type: "percent", value: 10, usesPerCustomer: 1, active: true },
    PCT10: { type: "percent", value: 10, active: true },
    MIN50: { type: "fixed", value: 5, minSubtotal: 50.0, active: true },
    FLAT50: { type: "fixed", value: 50, active: true },
  },
  usageHistory: {},
  bxgyRules: [
    {
      id: "BXGY_3_1",
      sku: "SKU-A",
      buyQty: 3,
      getQty: 1,
      discountPercent: 100,
    },
  ],
  giftCards: {
    GC75: { balance: 75.0 },
    GC60: { balance: 60.0 },
    GC40: { balance: 40.0 },
    GC0: { balance: 0.0 },
  },
  carrierRates: { FEDEX: 12.0 },
});

const createEngine = (overrides = {}) =>
  new PromotionsEngine({ ...buildSeed(), ...overrides });

const historyFor = (status) => ({
  C1: { SAVE10: [{ orderId: "ORD-PRIOR", status }] },
});

const couponContext = (overrides = {}) => ({
  customerId: "C1",
  orderId: "ORD-1",
  subtotal: 100.0,
  shippingRate: 12.0,
  currency: "USD",
  ...overrides,
});

const orderRequest = (overrides = {}) => ({
  items: [{ sku: "SKU-B", qty: 2, unitPrice: 25.0 }],
  customerId: "C1",
  orderId: "ORD-1",
  carrierId: "FEDEX",
  ...overrides,
});

// ---------------------------------------------------------------------------
// The interface contract does not name the return fields of
// calculateOrderTotals. These aliases are the only tolerated names. A missing
// field fails loudly. Once the contract is fixed, reduce each list to one name.
// ---------------------------------------------------------------------------
const GRAND_TOTAL_KEYS = ["grandTotal", "total", "finalTotal", "orderTotal"];
const PAYABLE_KEYS = [
  "remainingDue",
  "amountDue",
  "finalPayable",
  "payableTotal",
];
const SHIPPING_KEYS = [
  "effectiveShipping",
  "shippingAmount",
  "shippingCost",
  "shipping",
];

const findNumber = (source, keys) => {
  const key = keys.find((k) => source && typeof source[k] === "number");
  return key === undefined ? undefined : source[key];
};

const requireNumber = (source, keys) => {
  const value = findNumber(source, keys);
  if (value === undefined) {
    throw new Error(
      `Expected one numeric field of [${keys.join(", ")}], got ${JSON.stringify(source)}`,
    );
  }
  return value;
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("Phase 3: Promotions & Discounts - Deterministic SQA Firewall", () => {
  let engine;

  beforeEach(() => {
    engine = createEngine();
  });

  describe("Category 1: Free Shipping Coupon & Carrier Rate Isolation", () => {
    test("Assert 01: active FREE_SHIP coupon sets effectiveShipping to 0.00", async () => {
      const result = await engine.applyCoupon("FREE_SHIP", couponContext());

      expect(result.applied).toBe(true);
      expect(result.effectiveShipping).toBe(0);
    });

    test("Assert 02: FREE_SHIP does not mutate the raw FEDEX carrier rate", async () => {
      const result = await engine.applyCoupon("FREE_SHIP", couponContext());

      expect(result.applied).toBe(true);
      expect(engine.getCarrierRate("FEDEX")).toBe(12.0);
    });

    test("Assert 03: order totals show $0.00 shipping while the carrier rate stays 12.00", async () => {
      const totals = await engine.calculateOrderTotals(
        orderRequest({ couponCode: "FREE_SHIP" }),
      );

      expect(requireNumber(totals, GRAND_TOTAL_KEYS)).toBe(50.0);
      const shipping = findNumber(totals, SHIPPING_KEYS);
      if (shipping !== undefined) {
        expect(shipping).toBe(0);
      }
      expect(engine.getCarrierRate("FEDEX")).toBe(12.0);
    });

    test("Assert 04: inactive FREE_SHIP coupon is rejected and shipping stays 12.00", async () => {
      const result = await engine.applyCoupon(
        "FREE_SHIP_EXPIRED",
        couponContext(),
      );
      const totals = await engine.calculateOrderTotals(
        orderRequest({ orderId: "ORD-2", couponCode: "FREE_SHIP_EXPIRED" }),
      );

      expect(result.applied).toBe(false);
      expect(result.effectiveShipping ?? 12.0).toBe(12.0);
      expect(requireNumber(totals, GRAND_TOTAL_KEYS)).toBe(62.0);
      expect(engine.getCarrierRate("FEDEX")).toBe(12.0);
    });

    test("Assert 05: discount plus shipping math is rounded to 2 decimals without drift", async () => {
      // 3 x 19.99 = 59.97; 10% = 5.997 -> 6.00; 59.97 - 6.00 + 12.00 = 65.97
      const result = await engine.applyCoupon(
        "PCT10",
        couponContext({ subtotal: 59.97 }),
      );
      const totals = await engine.calculateOrderTotals(
        orderRequest({
          orderId: "ORD-2",
          couponCode: "PCT10",
          items: [{ sku: "SKU-B", qty: 3, unitPrice: 19.99 }],
        }),
      );

      expect(result.discountAmount).toBe(6.0);
      expect(requireNumber(totals, GRAND_TOTAL_KEYS)).toBe(65.97);
    });
  });

  describe("Category 2: Per-Customer Coupon Usage Limits Across Refunds", () => {
    test("Assert 06: first-time use of SAVE10 succeeds", async () => {
      const result = await engine.applyCoupon("SAVE10", couponContext());

      expect(result.applied).toBe(true);
    });

    test("Assert 07: reuse after a prior applied order is rejected", async () => {
      engine = createEngine({ usageHistory: historyFor("applied") });

      const result = await engine.applyCoupon(
        "SAVE10",
        couponContext({ orderId: "ORD-2" }),
      );

      expect(result.applied).toBe(false);
      expect(result.errorCode).toBe("COUPON_USAGE_EXCEEDED");
    });

    test("Assert 08: reuse after a prior refunded order is still rejected", async () => {
      engine = createEngine({ usageHistory: historyFor("refunded") });

      const result = await engine.applyCoupon(
        "SAVE10",
        couponContext({ orderId: "ORD-2" }),
      );

      expect(result.applied).toBe(false);
      expect(result.errorCode).toBe("COUPON_USAGE_EXCEEDED");
    });

    test("Assert 09: a different customer can still apply SAVE10", async () => {
      engine = createEngine({ usageHistory: historyFor("applied") });

      const result = await engine.applyCoupon(
        "SAVE10",
        couponContext({ customerId: "C2", orderId: "ORD-2" }),
      );

      expect(result.applied).toBe(true);
    });

    test("Assert 10: usage count includes refunded records and prevents bypass", async () => {
      engine = createEngine({ usageHistory: historyFor("refunded") });

      expect(engine.getCustomerCouponUsageCount("C1", "SAVE10")).toBe(1);

      const result = await engine.applyCoupon(
        "SAVE10",
        couponContext({ orderId: "ORD-2" }),
      );

      expect(result.applied).toBe(false);
      expect(engine.getCustomerCouponUsageCount("C1", "SAVE10")).toBe(1);
    });
  });

  describe("Category 3: Buy X Get Y Whole-Set Enforcement", () => {
    const cart = (qty) => [{ sku: "SKU-A", qty, unitPrice: 20.0 }];

    test("Assert 11: qty 5 yields exactly 1 whole discounted unit", async () => {
      const result = await engine.calculateBuyXGetY(cart(5), "BXGY_3_1");

      expect(result.discountQty).toBe(1);
      expect(Number.isInteger(result.discountQty)).toBe(true);
      expect(result.lineDiscounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sku: "SKU-A", discountQty: 1 }),
        ]),
      );
    });

    test("Assert 12: qty 5 at 20.00 discounts exactly 20.00", async () => {
      const result = await engine.calculateBuyXGetY(cart(5), "BXGY_3_1");

      expect(result.discountAmount).toBe(20.0);
    });

    test("Assert 13: qty 3 (below complete set) yields no discount", async () => {
      const result = await engine.calculateBuyXGetY(cart(3), "BXGY_3_1");

      expect(result.discountQty).toBe(0);
      expect(result.discountAmount).toBe(0);
    });

    test("Assert 14: qty 4 (exact complete set) yields 1 discounted unit", async () => {
      const result = await engine.calculateBuyXGetY(cart(4), "BXGY_3_1");

      expect(result.discountQty).toBe(1);
    });

    test("Assert 15: qty 8 yields 2 discounted units worth 40.00", async () => {
      const result = await engine.calculateBuyXGetY(cart(8), "BXGY_3_1");

      expect(Number.isInteger(result.discountQty)).toBe(true);
      expect(result.discountQty).toBe(2);
      expect(result.discountAmount).toBe(40.0);
    });
  });

  describe("Category 4: Gift Card Partial Payment & Zero-Floor Invariant", () => {
    test("Assert 16: 75.00 card paying 60.00 leaves 15.00 balance and nothing due", async () => {
      const result = await engine.redeemGiftCard("GC75", 60.0, "ORD-1");

      expect(result.amountCovered).toBe(60.0);
      expect(result.remainingDue).toBe(0);
      expect(result.remainingBalance).toBe(15.0);
      expect(engine.getGiftCardBalance("GC75")).toBe(15.0);
    });

    test("Assert 17: redemption never issues cash change", async () => {
      const result = await engine.redeemGiftCard("GC75", 60.0, "ORD-1");

      expect(result.cashChange).toBe(0);
    });

    test("Assert 18: partial payment drains the card and leaves 20.00 due", async () => {
      const result = await engine.redeemGiftCard("GC40", 60.0, "ORD-1");

      expect(result.amountCovered).toBe(40.0);
      expect(result.remainingDue).toBe(20.0);
      expect(result.remainingBalance).toBe(0);
      expect(engine.getGiftCardBalance("GC40")).toBe(0);
    });

    test("Assert 19: exact balance leaves zero balance and zero due", async () => {
      const result = await engine.redeemGiftCard("GC60", 60.0, "ORD-1");

      expect(result.remainingBalance).toBe(0);
      expect(result.remainingDue).toBe(0);
      expect(engine.getGiftCardBalance("GC60")).toBe(0);
    });

    test("Assert 20: empty card covers nothing and never goes negative", async () => {
      const result = await engine.redeemGiftCard("GC0", 60.0, "ORD-1");

      expect(result.amountCovered).toBe(0);
      expect(result.remainingDue).toBe(60.0);
      expect(result.remainingBalance).toBe(0);
      expect(engine.getGiftCardBalance("GC0")).toBe(0);
    });
  });

  describe("Category 5: Minimum Subtotal, Invalid Inputs & Totals Consistency", () => {
    test("Assert 21: subtotal 45.00 below minSubtotal 50.00 is rejected", async () => {
      const result = await engine.applyCoupon(
        "MIN50",
        couponContext({ subtotal: 45.0 }),
      );

      expect(result.applied).toBe(false);
    });

    test("Assert 22: subtotal exactly at minSubtotal succeeds", async () => {
      const result = await engine.applyCoupon(
        "MIN50",
        couponContext({ subtotal: 50.0 }),
      );

      expect(result.applied).toBe(true);
      expect(result.discountAmount).toBe(5.0);
    });

    test("Assert 23: 10% coupon on 100.00 discounts 10.00", async () => {
      const result = await engine.applyCoupon(
        "PCT10",
        couponContext({ subtotal: 100.0 }),
      );

      expect(result.applied).toBe(true);
      expect(result.discountAmount).toBe(10.0);
    });

    test("Assert 24: fixed coupon is capped at the subtotal", async () => {
      const result = await engine.applyCoupon(
        "FLAT50",
        couponContext({ subtotal: 30.0 }),
      );
      const totals = await engine.calculateOrderTotals(
        orderRequest({
          orderId: "ORD-2",
          couponCode: "FLAT50",
          items: [{ sku: "SKU-B", qty: 1, unitPrice: 30.0 }],
        }),
      );

      expect(result.applied).toBe(true);
      expect(result.discountAmount).toBe(30.0);
      expect(requireNumber(totals, GRAND_TOTAL_KEYS)).toBeGreaterThanOrEqual(0);
    });

    test("Assert 25: combined BxGY, free shipping and gift card stay consistent", async () => {
      // 4 x 20.00 = 80.00; BxGY -20.00; shipping 0.00; gift card -40.00; due 20.00
      const totals = await engine.calculateOrderTotals(
        orderRequest({
          items: [{ sku: "SKU-A", qty: 4, unitPrice: 20.0 }],
          couponCode: "FREE_SHIP",
          giftCardCode: "GC40",
        }),
      );
      const payable =
        findNumber(totals, PAYABLE_KEYS) ??
        requireNumber(totals.giftCard, PAYABLE_KEYS);

      expect(payable).toBeGreaterThanOrEqual(0);
      expect(payable).toBe(20.0);
      expect(engine.getGiftCardBalance("GC40")).toBe(0);
      expect(engine.getCarrierRate("FEDEX")).toBe(12.0);
    });
  });
});
