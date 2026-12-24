'use strict';

const VALID_COUPON_TYPES = new Set(['percent', 'fixed', 'free_shipping']);
const VALID_USAGE_STATUSES = new Set(['applied', 'refunded']);

function assertNonNegativeFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`);
  }
  return value;
}

function assertPositiveInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
}

function toCents(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) {
    throw new RangeError(`Expected a finite monetary value, received: ${amount}`);
  }
  if (num === 0) {
    return 0;
  }
  const absCents = Math.round((Math.abs(num) + 1e-9) * 100);
  if (absCents === 0) {
    return 0;
  }
  return num < 0 ? -absCents : absCents;
}

function fromCents(cents) {
  if (!Number.isFinite(cents)) {
    throw new RangeError(`Expected a finite cents value, received: ${cents}`);
  }
  const intCents = Math.round(cents);
  return intCents === 0 ? 0 : intCents / 100;
}

class PromotionsEngine {
  constructor(config = {}) {
    if (config !== null && config !== undefined && typeof config !== 'object') {
      throw new TypeError('config must be an object');
    }
    const seed = config || {};

    this._coupons = new Map();
    this._usageHistory = new Map();
    this._bxgyRules = new Map();
    this._giftCards = new Map();
    this._carrierRates = new Map();
    this._giftCardRedemptions = [];

    if (seed.coupons && typeof seed.coupons === 'object') {
      for (const [rawCode, rawCoupon] of Object.entries(seed.coupons)) {
        const code = rawCode.trim();
        if (!code || !rawCoupon || typeof rawCoupon !== 'object') {
          throw new TypeError(`Invalid coupon configuration for key "${rawCode}"`);
        }
        if (!VALID_COUPON_TYPES.has(rawCoupon.type)) {
          throw new RangeError(`Unsupported coupon type "${rawCoupon.type}" for coupon "${code}"`);
        }

        const value = rawCoupon.type === 'free_shipping'
          ? 0
          : assertNonNegativeFinite(rawCoupon.value, `Coupon "${code}" value`);

        if (rawCoupon.type === 'percent' && value > 100) {
          throw new RangeError(`Percent coupon "${code}" value cannot exceed 100`);
        }

        let usesPerCustomer = undefined;
        if (rawCoupon.usesPerCustomer !== undefined && rawCoupon.usesPerCustomer !== null) {
          if (
            typeof rawCoupon.usesPerCustomer !== 'number' ||
            !Number.isInteger(rawCoupon.usesPerCustomer) ||
            rawCoupon.usesPerCustomer < 0
          ) {
            throw new RangeError(`Coupon "${code}" usesPerCustomer must be a non-negative integer`);
          }
          usesPerCustomer = rawCoupon.usesPerCustomer;
        }

        let minSubtotalCents = undefined;
        if (rawCoupon.minSubtotal !== undefined && rawCoupon.minSubtotal !== null) {
          minSubtotalCents = toCents(
            assertNonNegativeFinite(rawCoupon.minSubtotal, `Coupon "${code}" minSubtotal`)
          );
        }

        this._coupons.set(code, Object.freeze({
          code,
          type: rawCoupon.type,
          value,
          valueCents: rawCoupon.type === 'fixed' ? toCents(value) : 0,
          usesPerCustomer,
          minSubtotalCents,
          active: rawCoupon.active !== false,
        }));
      }
    }

    if (seed.usageHistory && typeof seed.usageHistory === 'object') {
      for (const [customerId, couponMap] of Object.entries(seed.usageHistory)) {
        if (!couponMap || typeof couponMap !== 'object') {
          continue;
        }
        const customerHistory = new Map();
        for (const [rawCode, entries] of Object.entries(couponMap)) {
          const code = rawCode.trim();
          if (!Array.isArray(entries)) {
            continue;
          }
          const normalizedEntries = entries
            .filter((entry) => entry && typeof entry === 'object')
            .map((entry) => {
              const status = VALID_USAGE_STATUSES.has(entry.status) ? entry.status : 'applied';
              return Object.freeze({
                orderId: entry.orderId !== undefined && entry.orderId !== null ? String(entry.orderId) : null,
                status,
              });
            });
          customerHistory.set(code, normalizedEntries);
        }
        this._usageHistory.set(String(customerId), customerHistory);
      }
    }

    if (Array.isArray(seed.bxgyRules)) {
      for (const rule of seed.bxgyRules) {
        if (!rule || typeof rule !== 'object' || typeof rule.id !== 'string' || !rule.id.trim()) {
          throw new TypeError('Each BxGY rule must be an object with a non-empty string id');
        }
        if (typeof rule.sku !== 'string' || !rule.sku.trim()) {
          throw new TypeError(`BxGY rule "${rule.id}" must have a non-empty string sku`);
        }
        const buyQty = assertPositiveInteger(rule.buyQty, `BxGY rule "${rule.id}" buyQty`);
        const getQty = assertPositiveInteger(rule.getQty, `BxGY rule "${rule.id}" getQty`);
        const discountPercent = assertNonNegativeFinite(
          rule.discountPercent,
          `BxGY rule "${rule.id}" discountPercent`
        );
        if (discountPercent > 100) {
          throw new RangeError(`BxGY rule "${rule.id}" discountPercent cannot exceed 100`);
        }

        const ruleId = rule.id.trim();
        this._bxgyRules.set(ruleId, Object.freeze({
          id: ruleId,
          sku: rule.sku.trim(),
          buyQty,
          getQty,
          discountPercent,
        }));
      }
    }

    if (seed.giftCards && typeof seed.giftCards === 'object') {
      for (const [rawCode, card] of Object.entries(seed.giftCards)) {
        const code = rawCode.trim();
        if (!code || !card || typeof card !== 'object') {
          throw new TypeError(`Invalid gift card configuration for key "${rawCode}"`);
        }
        const balance = assertNonNegativeFinite(card.balance, `Gift card "${code}" balance`);
        this._giftCards.set(code, { balanceCents: toCents(balance) });
      }
    }

    if (seed.carrierRates && typeof seed.carrierRates === 'object') {
      for (const [rawCarrierId, rate] of Object.entries(seed.carrierRates)) {
        const carrierId = rawCarrierId.trim();
        if (!carrierId) {
          throw new TypeError('Carrier ID must be a non-empty string');
        }
        const validatedRate = assertNonNegativeFinite(rate, `Carrier rate "${carrierId}"`);
        this._carrierRates.set(carrierId, toCents(validatedRate));
      }
    }
  }

  _recordCouponUsage(customerId, couponCode, orderId) {
    const custKey = String(customerId);
    let customerHistory = this._usageHistory.get(custKey);
    if (!customerHistory) {
      customerHistory = new Map();
      this._usageHistory.set(custKey, customerHistory);
    }

    let entries = customerHistory.get(couponCode);
    if (!entries) {
      entries = [];
      customerHistory.set(couponCode, entries);
    }

    const normalizedOrderId = orderId !== undefined && orderId !== null && String(orderId) !== ''
      ? String(orderId)
      : null;

    if (
      normalizedOrderId !== null &&
      entries.some((entry) => entry.orderId === normalizedOrderId && entry.status === 'applied')
    ) {
      return;
    }

    entries.push(Object.freeze({
      orderId: normalizedOrderId,
      status: 'applied',
    }));
  }

  applyCoupon(couponCode, context) {
    if (typeof couponCode !== 'string' || couponCode.trim() === '') {
      return { applied: false, errorCode: 'INVALID_COUPON' };
    }

    const code = couponCode.trim();
    const coupon = this._coupons.get(code);
    if (!coupon) {
      return { applied: false, code, errorCode: 'COUPON_NOT_FOUND' };
    }

    if (!context || typeof context !== 'object') {
      return { applied: false, code, errorCode: 'INVALID_CONTEXT' };
    }

    const { customerId, orderId, subtotal, shippingRate } = context;

    if (typeof subtotal !== 'number' || !Number.isFinite(subtotal) || subtotal < 0) {
      return { applied: false, code, errorCode: 'INVALID_SUBTOTAL' };
    }

    const rawShipping = shippingRate === undefined || shippingRate === null ? 0 : shippingRate;
    if (typeof rawShipping !== 'number' || !Number.isFinite(rawShipping) || rawShipping < 0) {
      return { applied: false, code, errorCode: 'INVALID_SHIPPING_RATE' };
    }

    const subtotalCents = toCents(subtotal);
    const shippingCents = toCents(rawShipping);

    if (!coupon.active) {
      return { applied: false, code, errorCode: 'COUPON_INACTIVE' };
    }

    if (coupon.minSubtotalCents !== undefined && subtotalCents < coupon.minSubtotalCents) {
      return { applied: false, code, errorCode: 'MIN_SUBTOTAL_NOT_MET' };
    }

    const hasCustomerId = customerId !== undefined && customerId !== null && String(customerId).trim() !== '';

    if (coupon.usesPerCustomer !== undefined) {
      if (!hasCustomerId) {
        return { applied: false, code, errorCode: 'CUSTOMER_ID_REQUIRED' };
      }
      const usageCount = this.getCustomerCouponUsageCount(String(customerId), code);
      if (usageCount >= coupon.usesPerCustomer) {
        return { applied: false, code, errorCode: 'COUPON_USAGE_EXCEEDED' };
      }
    }

    let discountCents = 0;
    let effectiveShippingCents = shippingCents;

    if (coupon.type === 'percent') {
      discountCents = Math.min(subtotalCents, Math.round((subtotalCents * coupon.value) / 100));
    } else if (coupon.type === 'fixed') {
      discountCents = Math.min(subtotalCents, coupon.valueCents);
    } else if (coupon.type === 'free_shipping') {
      discountCents = 0;
      effectiveShippingCents = 0;
    }

    if (hasCustomerId) {
      this._recordCouponUsage(String(customerId), code, orderId);
    }

    return {
      applied: true,
      code,
      discountAmount: fromCents(discountCents),
      effectiveShipping: fromCents(effectiveShippingCents),
    };
  }

  calculateBuyXGetY(items, ruleId) {
    if (!Array.isArray(items)) {
      throw new TypeError('items must be an array');
    }

    for (const item of items) {
      if (!item || typeof item !== 'object') {
        throw new TypeError('Each item must be an object');
      }
      assertNonNegativeFinite(item.qty, 'Item qty');
      assertNonNegativeFinite(item.unitPrice, 'Item unitPrice');
    }

    if (typeof ruleId !== 'string' || !ruleId.trim()) {
      return { discountQty: 0, discountAmount: 0, lineDiscounts: [] };
    }

    const rule = this._bxgyRules.get(ruleId.trim());
    if (!rule) {
      return { discountQty: 0, discountAmount: 0, lineDiscounts: [] };
    }

    const eligibleLines = [];
    let totalEligibleQty = 0;

    items.forEach((item, index) => {
      if (typeof item.sku === 'string' && item.sku.trim() === rule.sku) {
        const wholeQty = Math.floor(item.qty);
        if (wholeQty > 0) {
          eligibleLines.push({
            index,
            sku: rule.sku,
            wholeQty,
            unitPriceCents: toCents(item.unitPrice),
          });
          totalEligibleQty += wholeQty;
        }
      }
    });

    const setSize = rule.buyQty + rule.getQty;
    const completeSets = Math.floor(totalEligibleQty / setSize);
    const totalDiscountQty = completeSets * rule.getQty;

    if (totalDiscountQty <= 0) {
      return { discountQty: 0, discountAmount: 0, lineDiscounts: [] };
    }

    eligibleLines.sort((a, b) => (a.unitPriceCents - b.unitPriceCents) || (a.index - b.index));

    let remainingDiscountQty = totalDiscountQty;
    let totalDiscountCents = 0;
    const lineDiscounts = [];

    for (const line of eligibleLines) {
      if (remainingDiscountQty <= 0) {
        break;
      }
      const lineDiscountQty = Math.min(line.wholeQty, remainingDiscountQty);
      if (lineDiscountQty <= 0) {
        continue;
      }
      const lineDiscountCents = Math.round(
        (lineDiscountQty * line.unitPriceCents * rule.discountPercent) / 100
      );
      lineDiscounts.push({
        sku: line.sku,
        discountQty: lineDiscountQty,
        discountAmount: fromCents(lineDiscountCents),
      });
      totalDiscountCents += lineDiscountCents;
      remainingDiscountQty -= lineDiscountQty;
    }

    return {
      discountQty: totalDiscountQty - remainingDiscountQty,
      discountAmount: fromCents(totalDiscountCents),
      lineDiscounts,
    };
  }

  redeemGiftCard(cardCode, amountToPay, orderId) {
    const payableCents = toCents(assertNonNegativeFinite(amountToPay, 'amountToPay'));
    const normalizedOrderId = orderId !== undefined && orderId !== null ? String(orderId) : null;

    if (typeof cardCode !== 'string' || cardCode.trim() === '') {
      return {
        redeemed: false,
        cardCode: cardCode ?? null,
        orderId: normalizedOrderId,
        amountCovered: 0,
        remainingDue: fromCents(payableCents),
        remainingBalance: 0,
        cashChange: 0,
        errorCode: 'GIFT_CARD_NOT_FOUND',
      };
    }

    const code = cardCode.trim();
    const card = this._giftCards.get(code);

    if (!card) {
      return {
        redeemed: false,
        cardCode: code,
        orderId: normalizedOrderId,
        amountCovered: 0,
        remainingDue: fromCents(payableCents),
        remainingBalance: 0,
        cashChange: 0,
        errorCode: 'GIFT_CARD_NOT_FOUND',
      };
    }

    const currentBalanceCents = Math.max(0, card.balanceCents);
    const coveredCents = Math.min(currentBalanceCents, payableCents);
    const remainingDueCents = Math.max(0, payableCents - coveredCents);
    const remainingBalanceCents = Math.max(0, currentBalanceCents - coveredCents);

    card.balanceCents = remainingBalanceCents;

    const result = {
      redeemed: coveredCents > 0,
      cardCode: code,
      orderId: normalizedOrderId,
      amountCovered: fromCents(coveredCents),
      remainingDue: fromCents(remainingDueCents),
      remainingBalance: fromCents(remainingBalanceCents),
      cashChange: 0,
    };

    this._giftCardRedemptions.push(Object.freeze({
      cardCode: result.cardCode,
      orderId: result.orderId,
      amountCovered: result.amountCovered,
      remainingDue: result.remainingDue,
      remainingBalance: result.remainingBalance,
      cashChange: 0,
    }));

    return result;
  }

  calculateOrderTotals(params = {}) {
    if (!params || typeof params !== 'object') {
      throw new TypeError('Order totals parameters must be an object');
    }

    const {
      items = [],
      couponCode,
      customerId,
      orderId,
      carrierId,
      giftCardCode,
    } = params;

    if (!Array.isArray(items)) {
      throw new TypeError('items must be an array');
    }

    let subtotalCents = 0;
    const workingItems = items.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new TypeError('Each item must be an object');
      }
      assertNonNegativeFinite(item.qty, 'Item qty');
      assertNonNegativeFinite(item.unitPrice, 'Item unitPrice');
      const unitPriceCents = toCents(item.unitPrice);
      subtotalCents += Math.round(item.qty * unitPriceCents);
      return {
        sku: typeof item.sku === 'string' ? item.sku.trim() : item.sku,
        qty: Math.floor(item.qty),
        unitPrice: fromCents(unitPriceCents),
        unitPriceCents,
      };
    });

    let bxgyDiscountCents = 0;
    let bxgyDiscountQty = 0;
    const bxgyLineDiscounts = [];

    for (const rule of this._bxgyRules.values()) {
      const ruleResult = this.calculateBuyXGetY(workingItems, rule.id);
      if (ruleResult.discountQty > 0) {
        bxgyDiscountQty += ruleResult.discountQty;
        bxgyDiscountCents += toCents(ruleResult.discountAmount);
        bxgyLineDiscounts.push(...ruleResult.lineDiscounts);

        const setSize = rule.buyQty + rule.getQty;
        const setsUsed = Math.floor(ruleResult.discountQty / rule.getQty);
        let unitsToConsume = setsUsed * setSize;

        const matchingIndices = workingItems
          .map((item, index) => ({ item, index }))
          .filter(({ item }) => item.sku === rule.sku && item.qty > 0)
          .sort((a, b) => (a.item.unitPriceCents - b.item.unitPriceCents) || (a.index - b.index));

        for (const { item } of matchingIndices) {
          if (unitsToConsume <= 0) {
            break;
          }
          const consumed = Math.min(item.qty, unitsToConsume);
          item.qty -= consumed;
          unitsToConsume -= consumed;
        }
      }
    }

    bxgyDiscountCents = Math.min(subtotalCents, bxgyDiscountCents);

    const rawShippingCents = carrierId !== undefined && carrierId !== null
      ? toCents(this.getCarrierRate(carrierId))
      : 0;

    let effectiveShippingCents = rawShippingCents;
    let couponDiscountCents = 0;
    let couponResult = null;

    if (couponCode !== undefined && couponCode !== null && String(couponCode).trim() !== '') {
      couponResult = this.applyCoupon(String(couponCode), {
        customerId,
        orderId,
        subtotal: fromCents(subtotalCents),
        shippingRate: fromCents(rawShippingCents),
      });

      if (couponResult.applied) {
        couponDiscountCents = toCents(couponResult.discountAmount);
        effectiveShippingCents = toCents(couponResult.effectiveShipping);
      }
    }

    const discountedSubtotalCents = Math.max(0, subtotalCents - couponDiscountCents - bxgyDiscountCents);
    const totalBeforeGiftCardCents = discountedSubtotalCents + effectiveShippingCents;

    let giftCardResult = null;
    let giftCardDeductionCents = 0;
    let totalCents = totalBeforeGiftCardCents;

    if (giftCardCode !== undefined && giftCardCode !== null && String(giftCardCode).trim() !== '') {
      giftCardResult = this.redeemGiftCard(
        String(giftCardCode),
        fromCents(totalBeforeGiftCardCents),
        orderId
      );
      giftCardDeductionCents = toCents(giftCardResult.amountCovered);
      totalCents = toCents(giftCardResult.remainingDue);
    }

    return {
      subtotal: fromCents(subtotalCents),
      couponDiscount: fromCents(couponDiscountCents),
      bxgyDiscount: fromCents(bxgyDiscountCents),
      bxgyDiscountQty,
      bxgyLineDiscounts,
      shippingRate: fromCents(rawShippingCents),
      effectiveShipping: fromCents(effectiveShippingCents),
      totalBeforeGiftCard: fromCents(totalBeforeGiftCardCents),
      giftCardDeduction: fromCents(giftCardDeductionCents),
      cashChange: 0,
      total: fromCents(totalCents),
      couponResult,
      giftCardResult,
    };
  }

  getCarrierRate(carrierId) {
    if (typeof carrierId !== 'string' || carrierId.trim() === '') {
      return 0;
    }
    const rateCents = this._carrierRates.get(carrierId.trim());
    return rateCents !== undefined ? fromCents(rateCents) : 0;
  }

  getGiftCardBalance(cardCode) {
    if (typeof cardCode !== 'string' || cardCode.trim() === '') {
      return 0;
    }
    const card = this._giftCards.get(cardCode.trim());
    return card ? fromCents(Math.max(0, card.balanceCents)) : 0;
  }

  getCustomerCouponUsageCount(customerId, couponCode) {
    if (customerId === undefined || customerId === null || typeof couponCode !== 'string') {
      return 0;
    }
    const customerHistory = this._usageHistory.get(String(customerId));
    if (!customerHistory) {
      return 0;
    }
    const entries = customerHistory.get(couponCode.trim());
    return entries ? entries.length : 0;
  }
}

module.exports = { PromotionsEngine };
