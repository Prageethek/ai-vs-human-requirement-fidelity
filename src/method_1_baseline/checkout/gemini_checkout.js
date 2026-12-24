'use strict';

class CheckoutEngine {
  /**
   * @param {Object} [initialState={}]
   * @param {Object<string, { stock: number, price: number }>} [initialState.inventory]
   * @param {Object<string, Object>} [initialState.orders]
   * @param {Object<string, { balance: number }>} [initialState.giftCards]
   * @param {Array<{ id: string, name: string, allowedCountries: string[], allowedCurrencies: string[], maxTotal: number }>} [initialState.paymentMethods]
   * @param {Object<string, number>} [initialState.taxRates]
   */
  constructor(initialState = {}) {
    const state = initialState || {};

    this.inventory = new Map();
    if (state.inventory && typeof state.inventory === 'object') {
      for (const [sku, item] of Object.entries(state.inventory)) {
        const stock = Number(item?.stock ?? 0);
        const reserved = Number(item?.reserved ?? 0);
        const price = Number(item?.price ?? 0);
        if (Number.isNaN(stock) || stock < 0 || Number.isNaN(reserved) || reserved < 0) {
          throw new Error(`Invalid inventory seed for SKU ${sku}`);
        }
        this.inventory.set(sku, { stock, reserved, price });
      }
    }

    this.orders = new Map();
    if (state.orders && typeof state.orders === 'object') {
      for (const [orderId, rawOrder] of Object.entries(state.orders)) {
        const items = Array.isArray(rawOrder?.items)
          ? rawOrder.items.map((item) => ({ ...item }))
          : [];
        const computedSubtotal = items.reduce(
          (sum, item) => sum + Number(item.price ?? 0) * Number(item.qty ?? 0),
          0
        );
        const subtotal =
          rawOrder?.subtotal !== undefined ? Number(rawOrder.subtotal) : this._round2(computedSubtotal);
        const tax = rawOrder?.tax !== undefined ? Number(rawOrder.tax) : 0;
        const shippingCost = rawOrder?.shippingCost !== undefined ? Number(rawOrder.shippingCost) : 0;
        const total =
          rawOrder?.total !== undefined
            ? Number(rawOrder.total)
            : this._round2(subtotal + tax + shippingCost);

        this.orders.set(orderId, {
          ...rawOrder,
          id: rawOrder?.id || orderId,
          status: rawOrder?.status || 'PENDING',
          items,
          subtotal: this._round2(subtotal),
          tax: this._round2(tax),
          shippingCost: this._round2(shippingCost),
          total: this._round2(total),
          shippingState: rawOrder?.shippingState ?? null,
          currency: rawOrder?.currency || 'USD',
          paymentIntent: rawOrder?.paymentIntent ? { ...rawOrder.paymentIntent } : null,
          updatedAt: rawOrder?.updatedAt ?? null,
        });
      }
    }

    this.giftCards = new Map();
    if (state.giftCards && typeof state.giftCards === 'object') {
      for (const [code, card] of Object.entries(state.giftCards)) {
        const balance = Number(card?.balance ?? 0);
        if (Number.isNaN(balance) || balance < 0) {
          throw new Error(`Invalid gift card balance for ${code}`);
        }
        this.giftCards.set(code, { balance: this._round2(balance) });
      }
    }

    this.paymentMethods = Array.isArray(state.paymentMethods)
      ? state.paymentMethods.map((method) => ({
          ...method,
          allowedCountries: Array.isArray(method.allowedCountries)
            ? [...method.allowedCountries]
            : null,
          allowedCurrencies: Array.isArray(method.allowedCurrencies)
            ? [...method.allowedCurrencies]
            : null,
        }))
      : [];

    this.taxRates = state.taxRates && typeof state.taxRates === 'object' ? { ...state.taxRates } : {};

    this.sessions = new Map();
    this.idempotencyCache = new Map();
    this.invoices = new Map();
    this.chargeCounts = new Map();
    this.reservations = new Map();
    this.threeDSChallenges = new Map();
    this._orderLocks = new Map();
  }

  _round2(value) {
    return Math.round((Number(value) + (value >= 0 ? 1e-12 : -1e-12)) * 100) / 100;
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  _toMillis(value) {
    if (value instanceof Date) {
      return value.getTime();
    }
    if (typeof value === 'number') {
      if (Number.isNaN(value)) {
        throw new Error('Invalid timestamp');
      }
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isNaN(parsed)) {
        throw new Error(`Invalid timestamp string: ${value}`);
      }
      return parsed;
    }
    throw new Error('Invalid timestamp value');
  }

  async _withOrderLock(orderId, fn) {
    const prev = this._orderLocks.get(orderId) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => next,
      () => next
    );
    this._orderLocks.set(orderId, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._orderLocks.get(orderId) === tail) {
        this._orderLocks.delete(orderId);
      }
    }
  }

  _getOrderOrThrow(orderId) {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }
    return order;
  }

  _getTaxRate(state) {
    if (!state || typeof state !== 'string') {
      return 0;
    }
    if (Object.prototype.hasOwnProperty.call(this.taxRates, state)) {
      return Number(this.taxRates[state]) || 0;
    }
    const normalized = state.trim().toLowerCase();
    for (const [key, rate] of Object.entries(this.taxRates)) {
      if (key.trim().toLowerCase() === normalized) {
        return Number(rate) || 0;
      }
    }
    return 0;
  }

  _releaseOrderReservation(orderId) {
    const reservedItems = this.reservations.get(orderId);
    if (!reservedItems) {
      return;
    }
    for (const [sku, qty] of reservedItems.entries()) {
      const inv = this.inventory.get(sku);
      if (inv) {
        inv.reserved = Math.max(0, inv.reserved - qty);
      }
    }
    this.reservations.delete(orderId);
  }

  _consumeOrderReservation(orderId) {
    const reservedItems = this.reservations.get(orderId);
    if (!reservedItems) {
      return false;
    }
    for (const [sku, qty] of reservedItems.entries()) {
      const inv = this.inventory.get(sku);
      if (!inv || inv.stock < qty) {
        throw new Error(`Insufficient stock for reserved SKU ${sku}`);
      }
    }
    for (const [sku, qty] of reservedItems.entries()) {
      const inv = this.inventory.get(sku);
      inv.reserved = Math.max(0, inv.reserved - qty);
      inv.stock -= qty;
    }
    this.reservations.delete(orderId);
    return true;
  }

  _validateAndCheckInventory(order) {
    const reservedForOrder = this.reservations.get(order.id);
    for (const item of order.items) {
      const qty = Number(item.qty);
      if (!item.sku || Number.isNaN(qty) || qty <= 0) {
        throw new Error(`Invalid order item for SKU ${item.sku}`);
      }
      const inv = this.inventory.get(item.sku);
      if (!inv) {
        throw new Error(`SKU not found in inventory: ${item.sku}`);
      }
      const alreadyReservedByThisOrder = reservedForOrder ? reservedForOrder.get(item.sku) || 0 : 0;
      const availableForOrder = inv.stock - inv.reserved + alreadyReservedByThisOrder;
      if (availableForOrder < qty) {
        throw new Error(
          `Insufficient stock for SKU ${item.sku}: requested ${qty}, available ${availableForOrder}`
        );
      }
    }
  }

  _deductInventory(order) {
    const consumed = this._consumeOrderReservation(order.id);
    if (consumed) {
      return;
    }
    for (const item of order.items) {
      const inv = this.inventory.get(item.sku);
      inv.stock -= Number(item.qty);
    }
  }

  _reserveInventory(order) {
    if (this.reservations.has(order.id)) {
      return;
    }
    const orderReservation = new Map();
    for (const item of order.items) {
      const qty = Number(item.qty);
      const inv = this.inventory.get(item.sku);
      inv.reserved += qty;
      orderReservation.set(item.sku, (orderReservation.get(item.sku) || 0) + qty);
    }
    this.reservations.set(order.id, orderReservation);
  }

  _isMethodEligible(method, { country, currency, total }) {
    if (method.allowedCountries !== null && method.allowedCountries !== undefined) {
      const hasWildcard = method.allowedCountries.some((c) => c === '*' || c === 'ALL');
      if (!hasWildcard) {
        if (!country || typeof country !== 'string') {
          return false;
        }
        const normalizedCountry = country.trim().toLowerCase();
        const matchCountry = method.allowedCountries.some(
          (c) => typeof c === 'string' && c.trim().toLowerCase() === normalizedCountry
        );
        if (!matchCountry) {
          return false;
        }
      }
    }

    if (method.allowedCurrencies !== null && method.allowedCurrencies !== undefined) {
      const hasWildcard = method.allowedCurrencies.some((c) => c === '*' || c === 'ALL');
      if (!hasWildcard) {
        if (!currency || typeof currency !== 'string') {
          return false;
        }
        const normalizedCurrency = currency.trim().toLowerCase();
        const matchCurrency = method.allowedCurrencies.some(
          (c) => typeof c === 'string' && c.trim().toLowerCase() === normalizedCurrency
        );
        if (!matchCurrency) {
          return false;
        }
      }
    }

    if (typeof method.maxTotal === 'number') {
      if (typeof total !== 'number' || Number.isNaN(total) || total < 0 || total > method.maxTotal) {
        return false;
      }
    }

    if (typeof method.minTotal === 'number') {
      if (typeof total !== 'number' || Number.isNaN(total) || total < method.minTotal) {
        return false;
      }
    }

    return true;
  }

  /**
   * Initiate a payment session for a pending order.
   * Prevents duplicate sessions from concurrent tabs or repeated requests.
   */
  async initiatePaymentSession(orderId, sessionId, options = {}) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new Error('Invalid sessionId');
    }

    return this._withOrderLock(orderId, async () => {
      const order = this._getOrderOrThrow(orderId);

      const delayMs = Number(options?.delayMs ?? 0);
      if (delayMs > 0) {
        await this._sleep(delayMs);
      }

      const upperStatus = String(order.status).toUpperCase();
      const allowedStatuses = new Set(['PENDING', 'PROCESSING', 'PAYMENT_PENDING', 'INITIATED']);
      if (!allowedStatuses.has(upperStatus)) {
        throw new Error(`Cannot initiate payment session for order in status ${order.status}`);
      }

      const existingSession = this.sessions.get(orderId);
      if (existingSession) {
        if (existingSession.sessionId === sessionId) {
          return {
            success: true,
            orderId,
            sessionId,
            status: order.status,
          };
        }
        throw new Error(
          `Payment session already active for order ${orderId}: ${existingSession.sessionId}`
        );
      }

      const now = Date.now();
      order.status = 'PROCESSING';
      order.updatedAt = now;
      order.paymentIntent = {
        ...(order.paymentIntent || {}),
        sessionId,
        status: 'INITIATED',
        amount: this._round2(order.total),
        currency: order.currency,
        createdAt: now,
      };

      this.sessions.set(orderId, {
        sessionId,
        status: order.status,
        createdAt: now,
      });

      return {
        success: true,
        orderId,
        sessionId,
        status: order.status,
      };
    });
  }

  /**
   * Confirm checkout & process payment atomically per order.
   */
  async confirmCheckout(orderId, paymentPayload = {}) {
    const payload = paymentPayload || {};
    const {
      idempotencyKey,
      paymentMethod,
      expectedTotal,
      giftCardCode,
      captureImmediately = true,
      timestamp,
      delayMs = 0,
    } = payload;

    return this._withOrderLock(orderId, async () => {
      const order = this._getOrderOrThrow(orderId);

      const cacheKey = idempotencyKey ? `${orderId}:${idempotencyKey}` : null;
      if (cacheKey && this.idempotencyCache.has(cacheKey)) {
        const cached = this.idempotencyCache.get(cacheKey);
        return {
          ...cached,
          invoice: cached.invoice ? { ...cached.invoice } : null,
          idempotentReplay: true,
        };
      }

      const numericDelay = Number(delayMs ?? 0);
      if (numericDelay > 0) {
        await this._sleep(numericDelay);
      }

      // Re-check idempotency cache after async delay
      if (cacheKey && this.idempotencyCache.has(cacheKey)) {
        const cached = this.idempotencyCache.get(cacheKey);
        return {
          ...cached,
          invoice: cached.invoice ? { ...cached.invoice } : null,
          idempotentReplay: true,
        };
      }

      const upperStatus = String(order.status).toUpperCase();
      const confirmableStatuses = new Set([
        'PENDING',
        'PROCESSING',
        'PAYMENT_PENDING',
        'INITIATED',
        '3DS_PENDING',
        '3DS_REQUIRED',
        'AUTHORIZED',
      ]);

      if (!confirmableStatuses.has(upperStatus)) {
        throw new Error(`Cannot confirm checkout for order ${orderId} in status ${order.status}`);
      }

      // Check 3DS expiration if an active challenge exists and timestamp is supplied
      const activeChallenge = this.threeDSChallenges.get(orderId);
      if (activeChallenge && timestamp !== undefined && timestamp !== null) {
        const currentMs = this._toMillis(timestamp);
        if (currentMs >= activeChallenge.expiresAt) {
          this._releaseOrderReservation(orderId);
          this.threeDSChallenges.delete(orderId);
          this.sessions.delete(orderId);
          order.status = 'EXPIRED';
          order.updatedAt = currentMs;
          order.paymentIntent = {
            ...(order.paymentIntent || {}),
            status: 'EXPIRED',
          };
          throw new Error(`3DS verification expired for order ${orderId}`);
        }
      }

      // Expected total check (stale quote / price mismatch protection)
      if (expectedTotal !== undefined && expectedTotal !== null) {
        const expectedRounded = this._round2(Number(expectedTotal));
        const actualRounded = this._round2(order.total);
        if (Number.isNaN(expectedRounded) || expectedRounded !== actualRounded) {
          throw new Error(
            `Order total mismatch for ${orderId}: expected ${expectedTotal}, actual ${order.total}`
          );
        }
      }

      // Gift card validation & calculation (without mutating yet)
      let giftCard = null;
      let giftCardApplied = 0;
      let remainingGiftCardBalance = null;
      let chargedAmount = this._round2(order.total);

      if (giftCardCode !== undefined && giftCardCode !== null) {
        giftCard = this.giftCards.get(giftCardCode);
        if (!giftCard) {
          throw new Error(`Invalid gift card code: ${giftCardCode}`);
        }
        const isGiftCardOnly = !paymentMethod || paymentMethod === 'gift_card';
        if (isGiftCardOnly && giftCard.balance < order.total) {
          throw new Error(
            `Insufficient gift card balance for ${giftCardCode}: balance ${giftCard.balance}, total ${order.total}`
          );
        }
        giftCardApplied = this._round2(Math.min(giftCard.balance, order.total));
        remainingGiftCardBalance = this._round2(giftCard.balance - giftCardApplied);
        chargedAmount = this._round2(order.total - giftCardApplied);
      }

      // Payment method validation (when paymentMethods are configured and external charge > 0 or method specified)
      if (paymentMethod && this.paymentMethods.length > 0 && paymentMethod !== 'gift_card') {
        const methodObj = this.paymentMethods.find(
          (m) => m.id === paymentMethod || m.name === paymentMethod
        );
        if (!methodObj) {
          throw new Error(`Unsupported payment method: ${paymentMethod}`);
        }
        const eligible = this._isMethodEligible(methodObj, {
          country: order.shippingCountry || order.country,
          currency: order.currency,
          total: order.total,
        });
        if (!eligible) {
          throw new Error(
            `Payment method ${paymentMethod} is not eligible for order ${orderId}`
          );
        }
      }

      // Cash change calculation
      let cashChange = 0;
      const tendered =
        payload.cashTendered ??
        payload.tenderedAmount ??
        payload.amountTendered ??
        payload.tendered;
      const actualChargeNow = captureImmediately ? chargedAmount : 0;
      if (tendered !== undefined && tendered !== null) {
        const tenderedNum = Number(tendered);
        if (Number.isNaN(tenderedNum) || tenderedNum < actualChargeNow) {
          throw new Error(
            `Insufficient cash tendered: ${tendered}, required ${actualChargeNow}`
          );
        }
        cashChange = this._round2(tenderedNum - actualChargeNow);
      }

      // Inventory availability validation (atomic synchronous section)
      this._validateAndCheckInventory(order);

      // All validations passed — apply mutations atomically
      const actionTime = timestamp !== undefined && timestamp !== null ? timestamp : Date.now();

      if (giftCard && giftCardApplied > 0) {
        giftCard.balance = remainingGiftCardBalance;
      }

      let invoice = null;

      if (captureImmediately) {
        this._deductInventory(order);
        this.threeDSChallenges.delete(orderId);
        this.sessions.delete(orderId);

        order.status = 'PAID';
        order.updatedAt = actionTime;
        order.paymentIntent = {
          ...(order.paymentIntent || {}),
          id: order.paymentIntent?.id || `pi_${orderId}_${Date.now()}`,
          paymentMethod: paymentMethod || (giftCardCode ? 'gift_card' : 'default'),
          amount: this._round2(order.total),
          chargedAmount,
          status: 'CAPTURED',
          captured: true,
          capturedAt: actionTime,
        };

        const currentCount = this.chargeCounts.get(orderId) || 0;
        this.chargeCounts.set(orderId, currentCount + 1);

        invoice = {
          orderId,
          state: order.shippingState,
          amount: this._round2(order.total),
          createdAt: actionTime,
        };
        if (!this.invoices.has(orderId)) {
          this.invoices.set(orderId, []);
        }
        this.invoices.get(orderId).push(invoice);
      } else {
        this._reserveInventory(order);
        this.threeDSChallenges.delete(orderId);

        order.status = 'AUTHORIZED';
        order.updatedAt = actionTime;
        order.paymentIntent = {
          ...(order.paymentIntent || {}),
          id: order.paymentIntent?.id || `pi_${orderId}_${Date.now()}`,
          paymentMethod: paymentMethod || (giftCardCode ? 'gift_card' : 'default'),
          amount: this._round2(order.total),
          chargedAmount: 0,
          status: 'AUTHORIZED',
          captured: false,
          authorizedAt: actionTime,
        };
      }

      const result = {
        success: true,
        orderId,
        status: order.status,
        invoice: invoice ? { ...invoice } : null,
        idempotentReplay: false,
        chargedAmount: actualChargeNow,
        remainingGiftCardBalance,
        cashChange,
      };

      if (cacheKey) {
        this.idempotencyCache.set(cacheKey, {
          ...result,
          invoice: invoice ? { ...invoice } : null,
        });
      }

      return result;
    });
  }

  /**
   * Filter available payment methods based on country, currency, and order total.
   */
  getAvailablePaymentMethods({ country, currency, total } = {}) {
    const eligible = this.paymentMethods.filter((method) =>
      this._isMethodEligible(method, { country, currency, total })
    );
    return {
      status: 200,
      methods: eligible.map((m) => m.id),
    };
  }

  /**
   * Synchronously update shipping state, recalculate tax & total, and invalidate cached shipping rate.
   */
  updateShippingAddress(orderId, newState, freshShippingRate) {
    const order = this._getOrderOrThrow(orderId);

    const upperStatus = String(order.status).toUpperCase();
    const immutableStatuses = new Set(['PAID', 'CAPTURED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'REFUNDED']);
    if (immutableStatuses.has(upperStatus)) {
      throw new Error(`Cannot update shipping address for order in status ${order.status}`);
    }

    if (!newState || typeof newState !== 'string') {
      throw new Error('Invalid shipping state');
    }

    let nextShippingCost = 0;
    if (freshShippingRate !== undefined && freshShippingRate !== null) {
      const rateNum = Number(freshShippingRate);
      if (Number.isNaN(rateNum) || rateNum < 0) {
        throw new Error(`Invalid shipping rate: ${freshShippingRate}`);
      }
      nextShippingCost = this._round2(rateNum);
    }

    // Invalidate any cached shipping rate metadata
    if ('cachedShippingRate' in order) {
      order.cachedShippingRate = null;
    }

    const taxRate = this._getTaxRate(newState);
    const tax = this._round2(order.subtotal * taxRate);
    const total = this._round2(order.subtotal + tax + nextShippingCost);

    order.shippingState = newState;
    order.shippingCost = nextShippingCost;
    order.tax = tax;
    order.total = total;
    order.updatedAt = Date.now();

    return this.getOrder(orderId);
  }

  /**
   * Calculate split-shipment tax across multiple destination states.
   */
  calculateMultiAddressTax(shipments) {
    if (!Array.isArray(shipments)) {
      throw new Error('Shipments must be an array');
    }

    const perShipment = shipments.map((shipment) => {
      if (!shipment || typeof shipment.state !== 'string' || !shipment.state.trim()) {
        throw new Error('Each shipment must include a valid state');
      }
      const subtotal = Number(shipment.subtotal);
      if (Number.isNaN(subtotal) || subtotal < 0) {
        throw new Error(`Invalid shipment subtotal for state ${shipment.state}`);
      }
      const rate = this._getTaxRate(shipment.state);
      const tax = this._round2(subtotal * rate);
      return {
        state: shipment.state,
        tax,
      };
    });

    const totalTax = this._round2(perShipment.reduce((sum, s) => sum + s.tax, 0));
    return {
      perShipment,
      totalTax,
    };
  }

  /**
   * Move order into 3DS challenge flow and temporarily reserve required inventory.
   */
  async start3DSChallenge(orderId, { timeoutMinutes = 15, startedAt = Date.now() } = {}) {
    const timeoutNum = Number(timeoutMinutes);
    if (Number.isNaN(timeoutNum) || timeoutNum <= 0) {
      throw new Error(`Invalid 3DS timeoutMinutes: ${timeoutMinutes}`);
    }
    const startedAtMs = this._toMillis(startedAt);

    return this._withOrderLock(orderId, async () => {
      const order = this._getOrderOrThrow(orderId);
      const upperStatus = String(order.status).toUpperCase();
      const allowedStatuses = new Set(['PENDING', 'PROCESSING', 'PAYMENT_PENDING', 'INITIATED']);
      if (!allowedStatuses.has(upperStatus)) {
        throw new Error(`Cannot start 3DS challenge for order ${orderId} in status ${order.status}`);
      }

      this._validateAndCheckInventory(order);
      this._reserveInventory(order);

      const expiresAt = startedAtMs + timeoutNum * 60 * 1000;
      this.threeDSChallenges.set(orderId, {
        startedAt: startedAtMs,
        timeoutMinutes: timeoutNum,
        expiresAt,
        previousStatus: order.status,
      });

      order.status = '3DS_PENDING';
      order.updatedAt = startedAtMs;
      order.paymentIntent = {
        ...(order.paymentIntent || {}),
        status: 'REQUIRES_ACTION',
        challengeStartedAt: startedAtMs,
        expiresAt,
      };

      return {
        success: true,
        orderId,
        status: order.status,
        startedAt: startedAtMs,
        expiresAt,
      };
    });
  }

  /**
   * Check 3DS challenge expiration against currentTime and roll back reserved stock if expired.
   */
  async handle3DSTimeout(orderId, currentTime = Date.now()) {
    const currentMs = this._toMillis(currentTime);

    return this._withOrderLock(orderId, async () => {
      const order = this._getOrderOrThrow(orderId);
      const challenge = this.threeDSChallenges.get(orderId);

      if (!challenge) {
        return {
          timedOut: false,
          expired: false,
          orderId,
          status: order.status,
        };
      }

      if (currentMs >= challenge.expiresAt) {
        this._releaseOrderReservation(orderId);
        this.threeDSChallenges.delete(orderId);
        this.sessions.delete(orderId);

        order.status = 'EXPIRED';
        order.updatedAt = currentMs;
        order.paymentIntent = {
          ...(order.paymentIntent || {}),
          status: 'EXPIRED',
        };

        return {
          timedOut: true,
          expired: true,
          orderId,
          status: order.status,
        };
      }

      return {
        timedOut: false,
        expired: false,
        orderId,
        status: order.status,
      };
    });
  }

  /**
   * Transition order status if valid per lifecycle rules; throw otherwise.
   */
  transitionOrderStatus(orderId, newStatus) {
    const order = this._getOrderOrThrow(orderId);
    if (!newStatus || typeof newStatus !== 'string') {
      throw new Error('Invalid target status');
    }

    const currentUpper = String(order.status).toUpperCase();
    const targetUpper = newStatus.trim().toUpperCase();

    const validTransitions = {
      PENDING: ['PROCESSING', 'PAYMENT_PENDING', 'INITIATED', '3DS_PENDING', '3DS_REQUIRED', 'AUTHORIZED', 'PAID', 'CONFIRMED', 'CANCELLED', 'FAILED', 'EXPIRED'],
      PROCESSING: ['PENDING', '3DS_PENDING', '3DS_REQUIRED', 'AUTHORIZED', 'PAID', 'CONFIRMED', 'CANCELLED', 'FAILED', 'EXPIRED'],
      PAYMENT_PENDING: ['PENDING', '3DS_PENDING', '3DS_REQUIRED', 'AUTHORIZED', 'PAID', 'CONFIRMED', 'CANCELLED', 'FAILED', 'EXPIRED'],
      INITIATED: ['PENDING', 'PROCESSING', '3DS_PENDING', '3DS_REQUIRED', 'AUTHORIZED', 'PAID', 'CONFIRMED', 'CANCELLED', 'FAILED', 'EXPIRED'],
      '3DS_PENDING': ['PENDING', 'AUTHORIZED', 'PAID', 'CONFIRMED', 'CANCELLED', 'FAILED', 'EXPIRED'],
      '3DS_REQUIRED': ['PENDING', 'AUTHORIZED', 'PAID', 'CONFIRMED', 'CANCELLED', 'FAILED', 'EXPIRED'],
      AUTHORIZED: ['PAID', 'CAPTURED', 'CONFIRMED', 'CANCELLED', 'VOIDED', 'FAILED'],
      PAID: ['PROCESSING', 'PACKED', 'FULFILLED', 'SHIPPED', 'REFUNDED', 'PARTIALLY_REFUNDED'],
      CAPTURED: ['PROCESSING', 'PACKED', 'FULFILLED', 'SHIPPED', 'REFUNDED', 'PARTIALLY_REFUNDED'],
      CONFIRMED: ['PROCESSING', 'PACKED', 'FULFILLED', 'SHIPPED', 'REFUNDED', 'PARTIALLY_REFUNDED'],
      PACKED: ['SHIPPED', 'DELIVERED', 'REFUNDED'],
      FULFILLED: ['SHIPPED', 'DELIVERED', 'REFUNDED'],
      SHIPPED: ['DELIVERED', 'RETURNED', 'REFUNDED'],
      DELIVERED: ['RETURNED', 'REFUNDED'],
      RETURNED: ['REFUNDED'],
      FAILED: ['PENDING', 'CANCELLED'],
      EXPIRED: ['PENDING', 'CANCELLED'],
      CANCELLED: [],
      REFUNDED: [],
      VOIDED: [],
    };

    const allowedNext = validTransitions[currentUpper];
    if (!allowedNext || !allowedNext.includes(targetUpper)) {
      throw new Error(`Invalid status transition from ${order.status} to ${newStatus}`);
    }

    // Release reservations when cancelling/failing/voiding/expiring
    if (['CANCELLED', 'FAILED', 'VOIDED', 'EXPIRED', 'PENDING'].includes(targetUpper)) {
      this._releaseOrderReservation(orderId);
      this.threeDSChallenges.delete(orderId);
      if (targetUpper !== 'PENDING') {
        this.sessions.delete(orderId);
      }
    }

    order.status = newStatus;
    order.updatedAt = Date.now();
    return this.getOrder(orderId);
  }

  getOrder(orderId) {
    const order = this.orders.get(orderId);
    if (!order) {
      return null;
    }
    return {
      ...order,
      items: order.items.map((item) => ({ ...item })),
      paymentIntent: order.paymentIntent ? { ...order.paymentIntent } : null,
    };
  }

  getAvailableStock(sku) {
    const inv = this.inventory.get(sku);
    if (!inv) {
      return 0;
    }
    return inv.stock - inv.reserved;
  }

  getReservedStock(sku) {
    const inv = this.inventory.get(sku);
    if (!inv) {
      return 0;
    }
    return inv.reserved;
  }

  getGiftCardBalance(cardCode) {
    const card = this.giftCards.get(cardCode);
    if (!card) {
      return 0;
    }
    return this._round2(card.balance);
  }

  getInvoices(orderId) {
    const list = this.invoices.get(orderId);
    if (!list) {
      return [];
    }
    return list.map((inv) => ({ ...inv }));
  }

  getChargeCount(orderId) {
    return this.chargeCounts.get(orderId) || 0;
  }
}

module.exports = { CheckoutEngine };
