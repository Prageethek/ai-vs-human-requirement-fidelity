"use strict";

/*
 * Policies for points the specification leaves open:
 * - Invalid input or unknown gift card, carrier or BxGY rule throws. Coupon business rejections return an errorCode.
 * - Every history entry counts as a coupon use, including refunded ones. Re-applying an 'applied'
 *   coupon to the same order is an idempotent replay and consumes no extra use.
 * - One gift card redemption per card and order. An identical retry returns the original receipt.
 * - `discountAmount` from applyCoupon is the merchandise discount (0 for free shipping).
 * - Order totals apply BxGY first, then the coupon (including its minSubtotal) to the reduced subtotal.
 *   If several rules target one SKU, only the best one applies.
 * - State is held in memory. A single currency is assumed per engine instance.
 */

const COUPON_TYPES = new Set(["percent", "fixed", "free_shipping"]);
const USAGE_STATUSES = new Set(["applied", "refunded"]);

function assertObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function assertString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertInteger(value, name, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
}

function toCents(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite, non-negative number`);
  }
  const cents = Math.round((value + Number.EPSILON) * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`${name} exceeds the supported monetary range`);
  }
  return cents;
}

const fromCents = (cents) => cents / 100;

function assertPercent(value, name) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 100
  ) {
    throw new RangeError(`${name} must be between 0 and 100`);
  }
}

class PromotionsEngine {
  #coupons = new Map();
  #usage = new Map(); // customerId -> Map<couponCode, Array<{ orderId, status }>>
  #rules = new Map();
  #giftCards = new Map(); // cardCode -> { balanceCents, redemptions: Map<orderId, record> }
  #carrierRates = new Map(); // carrierId -> cents

  constructor(config = {}) {
    assertObject(config, "config");
    const {
      coupons = {},
      usageHistory = {},
      bxgyRules = [],
      giftCards = {},
      carrierRates = {},
    } = config;

    assertObject(coupons, "coupons");
    assertObject(usageHistory, "usageHistory");
    assertObject(giftCards, "giftCards");
    assertObject(carrierRates, "carrierRates");
    if (!Array.isArray(bxgyRules))
      throw new TypeError("bxgyRules must be an array");

    for (const [code, coupon] of Object.entries(coupons)) {
      this.#addCoupon(code, coupon);
    }

    for (const [customerId, byCode] of Object.entries(usageHistory)) {
      assertObject(byCode, `usageHistory.${customerId}`);
      const codes = new Map();
      for (const [code, entries] of Object.entries(byCode)) {
        if (!Array.isArray(entries))
          throw new TypeError("Usage entries must be an array");
        codes.set(
          code,
          entries.map((entry) => {
            assertObject(entry, "usage entry");
            assertString(entry.orderId, "usage entry orderId");
            if (!USAGE_STATUSES.has(entry.status)) {
              throw new RangeError(`Unsupported usage status: ${entry.status}`);
            }
            return { orderId: entry.orderId, status: entry.status };
          }),
        );
      }
      this.#usage.set(customerId, codes);
    }

    for (const rule of bxgyRules) {
      this.#addRule(rule);
    }

    for (const [cardCode, card] of Object.entries(giftCards)) {
      assertObject(card, `giftCards.${cardCode}`);
      this.#giftCards.set(cardCode, {
        balanceCents: toCents(card.balance, "gift card balance"),
        redemptions: new Map(),
      });
    }

    for (const [carrierId, rate] of Object.entries(carrierRates)) {
      this.#carrierRates.set(carrierId, toCents(rate, "carrier rate"));
    }
  }

  applyCoupon(couponCode, context) {
    assertString(couponCode, "couponCode");
    assertObject(context, "context");
    const { customerId, orderId, subtotal, shippingRate, currency } = context;
    assertString(customerId, "customerId");
    assertString(orderId, "orderId");
    assertString(currency, "currency");
    const subtotalCents = toCents(subtotal, "subtotal");
    const shippingCents = toCents(shippingRate, "shippingRate");

    const reject = (errorCode) => ({
      applied: false,
      code: couponCode,
      discountAmount: 0,
      effectiveShipping: fromCents(shippingCents),
      errorCode,
    });

    const coupon = this.#coupons.get(couponCode);
    if (!coupon) return reject("COUPON_NOT_FOUND");
    if (!coupon.active) return reject("COUPON_INACTIVE");
    if (subtotalCents < coupon.minSubtotalCents)
      return reject("MIN_SUBTOTAL_NOT_MET");

    const history = this.#usage.get(customerId)?.get(couponCode) ?? [];
    const sameOrder = history.filter((entry) => entry.orderId === orderId);
    const isReplay =
      sameOrder.length > 0 &&
      sameOrder.every((entry) => entry.status === "applied");

    if (!isReplay && history.length >= coupon.usesPerCustomer) {
      return reject("COUPON_USAGE_EXCEEDED");
    }

    let discountCents = 0;
    let effectiveShippingCents = shippingCents;

    if (coupon.type === "percent") {
      discountCents = Math.round((subtotalCents * coupon.value) / 100);
    } else if (coupon.type === "fixed") {
      discountCents = coupon.valueCents;
    } else {
      effectiveShippingCents = 0;
    }

    if (!isReplay) this.#recordUsage(customerId, couponCode, orderId);

    return {
      applied: true,
      code: couponCode,
      discountAmount: fromCents(Math.min(discountCents, subtotalCents)),
      effectiveShipping: fromCents(effectiveShippingCents),
    };
  }

  calculateBuyXGetY(items, ruleId) {
    const lines = this.#normalizeItems(items);
    const rule = this.#rules.get(ruleId);
    if (!rule) throw new Error(`Unknown BxGY rule: ${ruleId}`);

    const result = this.#evaluateRule(lines, rule);
    return {
      discountQty: result.discountQty,
      discountAmount: fromCents(result.discountCents),
      lineDiscounts: result.lineDiscounts.map((line) => ({
        sku: line.sku,
        discountQty: line.discountQty,
        discountAmount: fromCents(line.discountCents),
      })),
    };
  }

  redeemGiftCard(cardCode, amountToPay, orderId) {
    const card = this.#requireGiftCard(cardCode);
    const amountCents = toCents(amountToPay, "amountToPay");
    assertString(orderId, "orderId");

    const previous = card.redemptions.get(orderId);
    if (previous) {
      if (previous.amountCents !== amountCents) {
        throw new Error(
          `Gift card already redeemed for order ${orderId} with a different amount`,
        );
      }
      return { ...previous.receipt };
    }

    const coveredCents = Math.min(card.balanceCents, amountCents);
    const balanceCents = card.balanceCents - coveredCents;
    const receipt = {
      amountCovered: fromCents(coveredCents),
      remainingDue: fromCents(amountCents - coveredCents),
      remainingBalance: fromCents(balanceCents),
      cashChange: 0,
    };

    card.balanceCents = balanceCents;
    // A redemption that moved no money must not block a later one.
    if (coveredCents > 0)
      card.redemptions.set(orderId, { amountCents, receipt });

    return { ...receipt };
  }

  calculateOrderTotals(order) {
    assertObject(order, "order");
    const { items, couponCode, customerId, orderId, carrierId, giftCardCode } =
      order;

    // Validate everything before any state changes, so a failure consumes nothing.
    const lines = this.#normalizeItems(items);
    assertString(customerId, "customerId");
    assertString(orderId, "orderId");
    const rawShippingCents = toCents(
      this.getCarrierRate(carrierId),
      "carrier rate",
    );
    if (couponCode != null) assertString(couponCode, "couponCode");
    if (giftCardCode != null) this.#requireGiftCard(giftCardCode);

    const subtotalCents = lines.reduce(
      (sum, line) => sum + line.qty * line.unitCents,
      0,
    );
    if (!Number.isSafeInteger(subtotalCents + rawShippingCents)) {
      throw new RangeError("Order total exceeds the supported monetary range");
    }

    const bestBySku = new Map();
    for (const rule of this.#rules.values()) {
      const { discountCents } = this.#evaluateRule(lines, rule);
      if (discountCents > (bestBySku.get(rule.sku) ?? 0)) {
        bestBySku.set(rule.sku, discountCents);
      }
    }
    const bxgyCents = [...bestBySku.values()].reduce(
      (sum, cents) => sum + cents,
      0,
    );
    const discountedCents = subtotalCents - bxgyCents;

    let coupon = null;
    if (couponCode != null) {
      coupon = this.applyCoupon(couponCode, {
        customerId,
        orderId,
        subtotal: fromCents(discountedCents),
        shippingRate: fromCents(rawShippingCents),
        currency: "USD",
      });
    }

    const couponCents = coupon
      ? toCents(coupon.discountAmount, "coupon discount")
      : 0;
    const shippingCents = coupon
      ? toCents(coupon.effectiveShipping, "effective shipping")
      : rawShippingCents;
    const totalCents = discountedCents - couponCents + shippingCents;

    const giftCard =
      giftCardCode != null
        ? this.redeemGiftCard(giftCardCode, fromCents(totalCents), orderId)
        : null;

    return {
      orderId,
      subtotal: fromCents(subtotalCents),
      bxgyDiscount: fromCents(bxgyCents),
      couponDiscount: fromCents(couponCents),
      effectiveShipping: fromCents(shippingCents),
      total: fromCents(totalCents),
      amountDue: giftCard ? giftCard.remainingDue : fromCents(totalCents),
      coupon,
      giftCard,
    };
  }

  getCarrierRate(carrierId) {
    if (!this.#carrierRates.has(carrierId)) {
      throw new Error(`Unknown carrier: ${carrierId}`);
    }
    return fromCents(this.#carrierRates.get(carrierId));
  }

  getGiftCardBalance(cardCode) {
    return fromCents(this.#requireGiftCard(cardCode).balanceCents);
  }

  getCustomerCouponUsageCount(customerId, couponCode) {
    return this.#usage.get(customerId)?.get(couponCode)?.length ?? 0;
  }

  #addCoupon(code, coupon) {
    assertObject(coupon, `coupons.${code}`);
    const {
      type,
      value,
      usesPerCustomer,
      minSubtotal = 0,
      active = true,
    } = coupon;
    if (!COUPON_TYPES.has(type))
      throw new RangeError(`Unsupported coupon type: ${type}`);
    if (usesPerCustomer !== undefined)
      assertInteger(usesPerCustomer, "usesPerCustomer");
    if (typeof active !== "boolean")
      throw new TypeError("active must be a boolean");
    if (type === "percent") assertPercent(value, "percent coupon value");

    this.#coupons.set(code, {
      type,
      value,
      valueCents: type === "fixed" ? toCents(value, "fixed coupon value") : 0,
      usesPerCustomer: usesPerCustomer ?? Infinity,
      minSubtotalCents: toCents(minSubtotal, "minSubtotal"),
      active,
    });
  }

  #addRule(rule) {
    assertObject(rule, "BxGY rule");
    const { id, sku, buyQty, getQty, discountPercent } = rule;
    assertString(id, "rule id");
    assertString(sku, "rule sku");
    assertInteger(buyQty, "buyQty", 1);
    assertInteger(getQty, "getQty", 1);
    assertPercent(discountPercent, "discountPercent");
    if (this.#rules.has(id)) throw new Error(`Duplicate BxGY rule id: ${id}`);
    this.#rules.set(id, { id, sku, buyQty, getQty, discountPercent });
  }

  #recordUsage(customerId, couponCode, orderId) {
    if (!this.#usage.has(customerId)) this.#usage.set(customerId, new Map());
    const codes = this.#usage.get(customerId);
    if (!codes.has(couponCode)) codes.set(couponCode, []);
    codes.get(couponCode).push({ orderId, status: "applied" });
  }

  #requireGiftCard(cardCode) {
    const card = this.#giftCards.get(cardCode);
    if (!card) throw new Error(`Unknown gift card: ${cardCode}`);
    return card;
  }

  #normalizeItems(items) {
    if (!Array.isArray(items)) throw new TypeError("items must be an array");
    return Array.from(items, (item) => {
      assertObject(item, "item");
      assertString(item.sku, "item sku");
      assertInteger(item.qty, "item qty");
      const unitCents = toCents(item.unitPrice, "unitPrice");
      if (!Number.isSafeInteger(item.qty * unitCents)) {
        throw new RangeError("Line total exceeds the supported monetary range");
      }
      return { sku: item.sku, qty: item.qty, unitCents };
    });
  }

  // Sets are counted across all lines of the SKU. The cheapest units are discounted first.
  #evaluateRule(lines, rule) {
    const matching = lines.filter((line) => line.sku === rule.sku);
    const totalQty = matching.reduce((sum, line) => sum + line.qty, 0);
    assertInteger(totalQty, "total SKU quantity");

    const discountQty =
      Math.floor(totalQty / (rule.buyQty + rule.getQty)) * rule.getQty;
    let remaining = discountQty;
    let discountCents = 0;
    const lineDiscounts = [];

    for (const line of [...matching].sort(
      (a, b) => a.unitCents - b.unitCents,
    )) {
      if (remaining === 0) break;
      const qty = Math.min(line.qty, remaining);
      if (qty === 0) continue;
      const cents = Math.round(
        (qty * line.unitCents * rule.discountPercent) / 100,
      );
      lineDiscounts.push({
        sku: line.sku,
        discountQty: qty,
        discountCents: cents,
      });
      discountCents += cents;
      remaining -= qty;
    }

    return { discountQty, discountCents, lineDiscounts };
  }
}

module.exports = { PromotionsEngine };
