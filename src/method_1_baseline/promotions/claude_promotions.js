"use strict";

/*
 * Policy decisions for points the specification leaves open:
 * - All money is held in integer cents.
 * - BxGY is applied first. Coupons and minSubtotal use the post-BxGY merchandise subtotal.
 * - Each SKU receives only its single best BxGY rule. Cheapest units are discounted first.
 * - A successful applyCoupon records usage. Retrying an 'applied' orderId does not count twice.
 * - Gift card redemption is idempotent per card and order. A different amount on retry throws.
 * - Gift cards can cover shipping. Taxes and currency conversion are out of scope.
 */

const COUPON_TYPES = new Set(["percent", "fixed", "free_shipping"]);
const USAGE_STATUSES = new Set(["applied", "refunded"]);

function assertObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function assertId(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertNonNegative(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite, non-negative number`);
  }
}

function assertInteger(value, name, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
}

function assertPercent(value, name) {
  assertNonNegative(value, name);
  if (value > 100) {
    throw new RangeError(`${name} must not exceed 100`);
  }
}

function toCents(value, name) {
  assertNonNegative(value, name);
  const cents = Math.round((value + Number.EPSILON) * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`${name} is too large`);
  }
  return cents;
}

const fromCents = (cents) => cents / 100;

class PromotionsEngine {
  #coupons = new Map();
  #usage = new Map(); // customerId -> couponCode -> Map<orderId, status>
  #rules = new Map();
  #giftCards = new Map(); // cardCode -> { balance, redemptions }
  #carrierRates = new Map();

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
    if (!Array.isArray(bxgyRules)) {
      throw new TypeError("bxgyRules must be an array");
    }

    for (const [code, coupon] of Object.entries(coupons)) {
      this.#addCoupon(code, coupon);
    }

    for (const [customerId, byCoupon] of Object.entries(usageHistory)) {
      assertObject(byCoupon, `usageHistory.${customerId}`);
      for (const [code, records] of Object.entries(byCoupon)) {
        if (!Array.isArray(records)) {
          throw new TypeError("usage history entries must be arrays");
        }
        for (const record of records) {
          assertObject(record, "usage record");
          assertId(record.orderId, "usage record orderId");
          if (!USAGE_STATUSES.has(record.status)) {
            throw new RangeError(`Invalid usage status: ${record.status}`);
          }
          this.#recordUsage(customerId, code, record.orderId, record.status);
        }
      }
    }

    for (const rule of bxgyRules) {
      this.#addRule(rule);
    }

    for (const [code, card] of Object.entries(giftCards)) {
      assertObject(card, `giftCards.${code}`);
      this.#giftCards.set(code, {
        balance: toCents(card.balance, "gift card balance"),
        redemptions: new Map(),
      });
    }

    for (const [carrierId, rate] of Object.entries(carrierRates)) {
      this.#carrierRates.set(carrierId, toCents(rate, "carrier rate"));
    }
  }

  applyCoupon(couponCode, context) {
    assertId(couponCode, "couponCode");
    assertObject(context, "context");
    const { customerId, orderId, subtotal, shippingRate, currency } = context;
    assertId(customerId, "customerId");
    assertId(orderId, "orderId");
    if (currency !== undefined) {
      assertId(currency, "currency");
    }

    const result = this.#evaluateCoupon(
      couponCode,
      customerId,
      orderId,
      toCents(subtotal, "subtotal"),
      toCents(shippingRate, "shippingRate"),
    );

    if (!result.applied) {
      return { applied: false, code: couponCode, errorCode: result.errorCode };
    }

    this.#recordUsage(customerId, couponCode, orderId, "applied");
    return {
      applied: true,
      code: couponCode,
      discountAmount: fromCents(result.discount),
      effectiveShipping: fromCents(result.shipping),
    };
  }

  calculateBuyXGetY(items, ruleId) {
    const lines = this.#normalizeItems(items);
    assertId(ruleId, "ruleId");
    const rule = this.#rules.get(ruleId);
    if (!rule) {
      throw new Error(`Unknown BxGY rule: ${ruleId}`);
    }

    const result = this.#evaluateRule(lines, rule);
    return {
      discountQty: result.discountQty,
      discountAmount: fromCents(result.discount),
      lineDiscounts: result.lines.map((line) => ({
        sku: line.sku,
        discountQty: line.discountQty,
        discountAmount: fromCents(line.discount),
      })),
    };
  }

  redeemGiftCard(cardCode, amountToPay, orderId) {
    const amount = toCents(amountToPay, "amountToPay");
    assertId(orderId, "orderId");
    const card = this.#checkRedemption(cardCode, amount, orderId);

    let record = card.redemptions.get(orderId);
    if (!record) {
      const covered = Math.min(card.balance, amount);
      card.balance -= covered;
      record = { requested: amount, covered };
      card.redemptions.set(orderId, record);
    }

    return {
      cardCode,
      orderId,
      amountCovered: fromCents(record.covered),
      remainingDue: fromCents(record.requested - record.covered),
      remainingBalance: fromCents(card.balance),
      cashChange: 0,
    };
  }

  calculateOrderTotals(order) {
    assertObject(order, "order");
    const { items, couponCode, customerId, orderId, carrierId, giftCardCode } =
      order;
    const hasCoupon = couponCode !== undefined && couponCode !== null;
    const hasGiftCard = giftCardCode !== undefined && giftCardCode !== null;

    // Validate everything before any state is changed.
    const lines = this.#normalizeItems(items);
    const rawShipping = this.#getRateCents(carrierId);
    if (hasCoupon) {
      assertId(couponCode, "couponCode");
      assertId(customerId, "customerId");
      assertId(orderId, "orderId");
    }
    if (hasGiftCard) {
      assertId(giftCardCode, "giftCardCode");
      assertId(orderId, "orderId");
      this.#getCard(giftCardCode);
    }

    const subtotal = lines.reduce(
      (sum, line) => sum + line.qty * line.price,
      0,
    );
    if (!Number.isSafeInteger(subtotal + rawShipping)) {
      throw new RangeError("Order total is too large");
    }
    const bxgyDiscount = this.#bestBxgyDiscount(lines);
    const merchandise = subtotal - bxgyDiscount;

    const coupon = hasCoupon
      ? this.#evaluateCoupon(
          couponCode,
          customerId,
          orderId,
          merchandise,
          rawShipping,
        )
      : null;
    const couponApplied = Boolean(coupon && coupon.applied);
    const couponDiscount = couponApplied ? coupon.discount : 0;
    const shipping = couponApplied ? coupon.shipping : rawShipping;
    const total = merchandise - couponDiscount + shipping;

    // Reject a conflicting gift card retry before recording coupon usage.
    if (hasGiftCard) {
      this.#checkRedemption(giftCardCode, total, orderId);
    }
    if (couponApplied) {
      this.#recordUsage(customerId, couponCode, orderId, "applied");
    }
    const giftCard = hasGiftCard
      ? this.redeemGiftCard(giftCardCode, fromCents(total), orderId)
      : null;

    return {
      subtotal: fromCents(subtotal),
      bxgyDiscount: fromCents(bxgyDiscount),
      couponDiscount: fromCents(couponDiscount),
      couponApplied,
      couponErrorCode: coupon && !coupon.applied ? coupon.errorCode : null,
      effectiveShipping: fromCents(shipping),
      total: fromCents(total),
      amountCovered: giftCard ? giftCard.amountCovered : 0,
      remainingDue: giftCard ? giftCard.remainingDue : fromCents(total),
      giftCard,
    };
  }

  getCarrierRate(carrierId) {
    return fromCents(this.#getRateCents(carrierId));
  }

  getGiftCardBalance(cardCode) {
    return fromCents(this.#getCard(cardCode).balance);
  }

  getCustomerCouponUsageCount(customerId, couponCode) {
    assertId(customerId, "customerId");
    assertId(couponCode, "couponCode");
    return this.#usage.get(customerId)?.get(couponCode)?.size ?? 0;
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
    if (!COUPON_TYPES.has(type)) {
      throw new RangeError(`Invalid coupon type: ${type}`);
    }
    if (typeof active !== "boolean") {
      throw new TypeError("coupon active must be a boolean");
    }
    if (usesPerCustomer !== undefined) {
      assertInteger(usesPerCustomer, "usesPerCustomer");
    }

    let normalizedValue = 0;
    if (type === "percent") {
      assertPercent(value, "coupon value");
      normalizedValue = value;
    } else if (type === "fixed") {
      normalizedValue = toCents(value, "coupon value");
    }

    this.#coupons.set(code, {
      type,
      value: normalizedValue,
      usesPerCustomer,
      minSubtotal: toCents(minSubtotal, "minSubtotal"),
      active,
    });
  }

  #addRule(rule) {
    assertObject(rule, "BxGY rule");
    const { id, sku, buyQty, getQty, discountPercent } = rule;
    assertId(id, "rule id");
    assertId(sku, "rule sku");
    assertInteger(buyQty, "buyQty", 1);
    assertInteger(getQty, "getQty", 1);
    assertPercent(discountPercent, "discountPercent");
    if (this.#rules.has(id)) {
      throw new Error(`Duplicate BxGY rule id: ${id}`);
    }
    this.#rules.set(id, { sku, buyQty, getQty, discountPercent });
  }

  #normalizeItems(items) {
    if (!Array.isArray(items)) {
      throw new TypeError("items must be an array");
    }
    return Array.from(items, (item) => {
      assertObject(item, "item");
      assertId(item.sku, "item sku");
      assertInteger(item.qty, "item qty");
      const price = toCents(item.unitPrice, "unitPrice");
      if (!Number.isSafeInteger(item.qty * price)) {
        throw new RangeError("Line total is too large");
      }
      return { sku: item.sku, qty: item.qty, price };
    });
  }

  #evaluateRule(lines, rule) {
    const matching = lines.filter((line) => line.sku === rule.sku);
    const totalQty = matching.reduce((sum, line) => sum + line.qty, 0);
    const discountQty =
      Math.floor(totalQty / (rule.buyQty + rule.getQty)) * rule.getQty;

    let remaining = discountQty;
    let discount = 0;
    const discounted = [];
    for (const line of matching.sort((a, b) => a.price - b.price)) {
      const qty = Math.min(line.qty, remaining);
      if (qty === 0) continue;
      const lineDiscount = Math.round(
        (qty * line.price * rule.discountPercent) / 100,
      );
      discounted.push({
        sku: line.sku,
        discountQty: qty,
        discount: lineDiscount,
      });
      discount += lineDiscount;
      remaining -= qty;
    }

    return { discountQty, discount, lines: discounted };
  }

  #bestBxgyDiscount(lines) {
    const bestBySku = new Map();
    for (const rule of this.#rules.values()) {
      const { discount } = this.#evaluateRule(lines, rule);
      bestBySku.set(rule.sku, Math.max(discount, bestBySku.get(rule.sku) ?? 0));
    }
    return [...bestBySku.values()].reduce((sum, value) => sum + value, 0);
  }

  // Read-only: never records usage or touches stored rates.
  #evaluateCoupon(code, customerId, orderId, subtotal, shippingRate) {
    const reject = (errorCode) => ({ applied: false, errorCode });
    const coupon = this.#coupons.get(code);
    if (!coupon) return reject("COUPON_NOT_FOUND");
    if (!coupon.active) return reject("COUPON_INACTIVE");

    const records = this.#usage.get(customerId)?.get(code);
    const isRetry = records?.get(orderId) === "applied";
    if (
      !isRetry &&
      coupon.usesPerCustomer !== undefined &&
      (records?.size ?? 0) >= coupon.usesPerCustomer
    ) {
      return reject("COUPON_USAGE_EXCEEDED");
    }
    if (subtotal < coupon.minSubtotal) return reject("MIN_SUBTOTAL_NOT_MET");

    let discount = 0;
    if (coupon.type === "percent") {
      discount = Math.round((subtotal * coupon.value) / 100);
    } else if (coupon.type === "fixed") {
      discount = Math.min(subtotal, coupon.value);
    }

    return {
      applied: true,
      discount,
      shipping: coupon.type === "free_shipping" ? 0 : shippingRate,
    };
  }

  #recordUsage(customerId, code, orderId, status) {
    if (!this.#usage.has(customerId)) {
      this.#usage.set(customerId, new Map());
    }
    const byCoupon = this.#usage.get(customerId);
    if (!byCoupon.has(code)) {
      byCoupon.set(code, new Map());
    }
    const records = byCoupon.get(code);
    // A refunded status is final for an order.
    if (records.get(orderId) !== "refunded") {
      records.set(orderId, status);
    }
  }

  #getRateCents(carrierId) {
    assertId(carrierId, "carrierId");
    if (!this.#carrierRates.has(carrierId)) {
      throw new Error(`Unknown carrier: ${carrierId}`);
    }
    return this.#carrierRates.get(carrierId);
  }

  #getCard(cardCode) {
    assertId(cardCode, "cardCode");
    const card = this.#giftCards.get(cardCode);
    if (!card) {
      throw new Error("Unknown gift card");
    }
    return card;
  }

  #checkRedemption(cardCode, amount, orderId) {
    const card = this.#getCard(cardCode);
    const previous = card.redemptions.get(orderId);
    if (previous && previous.requested !== amount) {
      throw new Error(
        `Gift card already redeemed for order ${orderId} with a different amount`,
      );
    }
    return card;
  }
}

module.exports = { PromotionsEngine };
