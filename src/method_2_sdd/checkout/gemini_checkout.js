'use strict';

class CheckoutError extends Error {
  constructor(message, status, code) {
    super(code && !String(message).includes(code) ? `${code}: ${message}` : message);
    this.name = 'CheckoutError';
    this.status = status;
    this.code = code;
  }
}

class CheckoutEngine {
  /**
   * @param {Object} [initialState={}]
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
          throw new CheckoutError(`Invalid inventory seed for SKU ${sku}`, 400, 'INVALID_INVENTORY');
        }
        this.inventory.set(sku, { stock, reserved, price: this._round2(price) });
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
          rawOrder?.subtotal !== undefined
            ? this._round2(Number(rawOrder.subtotal))
            : this._round2(computedSubtotal);
        const tax = rawOrder?.tax !== undefined ? this._round2(Number(rawOrder.tax)) : 0;
        const shippingCost =
          rawOrder?.shippingCost !== undefined ? this._round2(Number(rawOrder.shippingCost)) : 0;
        const total =
          rawOrder?.total !== undefined
            ? this._round2(Number(rawOrder.total))
            : this._round2(subtotal + tax + shippingCost);

        this.orders.set(orderId, {
          ...rawOrder,
          id: rawOrder?.id || orderId,
          status: rawOrder?.status || 'pending_payment',
          items,
          subtotal,
          tax,
          shippingCost,
          total,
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
          throw new CheckoutError(
            `Invalid gift card balance for ${code}`,
            400,
            'INVALID_GIFT_CARD'
          );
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
    this._resourceLocks = new Map();
  }

  _round2(value) {
    const num = Number(value);
    if (Number.isNaN(num)) {
      return NaN;
    }
    return Math.round((num + (num >= 0 ? 1e-12 : -1e-12)) * 100) / 100;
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
        throw new CheckoutError('Invalid timestamp', 400, 'INVALID_TIMESTAMP');
      }
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isNaN(parsed)) {
        throw new CheckoutError(`Invalid timestamp string: ${value}`, 400, 'INVALID_TIMESTAMP');
      }
      return parsed;
    }
    throw new CheckoutError('Invalid timestamp value', 400, 'INVALID_TIMESTAMP');
  }

  /**
   * Acquires mutex queues for a sorted list of resource keys BEFORE any async delay
   * to prevent TOCTOU race conditions and guarantee deadlock freedom.
   */
  async _withResourceLocks(resourceKeys, fn) {
    const uniqueSortedKeys = Array.from(new Set(resourceKeys)).sort();
    const releases = [];

    for (const key of uniqueSortedKeys) {
      const prev = this._resourceLocks.get(key) || Promise.resolve();
      let release;
      const next = new Promise((resolve) => {
        release = resolve;
      });
      const tail = prev.then(
        () => next,
        () => next
      );
      this._resourceLocks.set(key, tail);
      releases.push({ key, tail, release });
      await prev;
    }

    try {
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        const { key, tail, release } = releases[i];
        release();
        if (this._resourceLocks.get(key) === tail) {
          this._resourceLocks.delete(key);
        }
      }
    }
  }

  _getOrderOrThrow(orderId) {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new CheckoutError(`Order not found: ${orderId}`, 404, 'ORDER_NOT_FOUND');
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

  _getAggregatedItems(items) {
    const needed = new Map();
    for (const item of items) {
      const qty = Number(item.qty);
      if (!item.sku || Number.isNaN(qty) || qty <= 0) {
        throw new CheckoutError(`Invalid order item for SKU ${item.sku}`, 400, 'INVALID_ITEM');
      }
      needed.set(item.sku, (needed.get(item.sku) || 0) + qty);
    }
    return needed;
  }

  _validateAndCheckInventory(order) {
    const needed = this._getAggregatedItems(order.items);
    const reservedForOrder = this.reservations.get(order.id);

    for (const [sku, qty] of needed.entries()) {
      const inv = this.inventory.get(sku);
      if (!inv) {
        throw new CheckoutError(`SKU not found in inventory: ${sku}`, 409, 'OUT_OF_STOCK');
      }
      const alreadyReservedByOrder = reservedForOrder ? reservedForOrder.get(sku) || 0 : 0;
      const availableForOrder = inv.stock - inv.reserved + alreadyReservedByOrder;
      if (availableForOrder < qty) {
        throw new CheckoutError(
          `Insufficient stock for SKU ${sku}: requested ${qty}, available ${availableForOrder}`,
          409,
          'OUT_OF_STOCK'
        );
      }
    }
  }

  _reserveInventory(order) {
    if (this.reservations.has(order.id)) {
      return;
    }
    const needed = this._getAggregatedItems(order.items);
    const orderReservation = new Map();
    for (const [sku, qty] of needed.entries()) {
      const inv = this.inventory.get(sku);
      inv.reserved += qty;
      orderReservation.set(sku, qty);
    }
    this.reservations.set(order.id, orderReservation);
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
        throw new CheckoutError(`Insufficient stock for reserved SKU ${sku}`, 409, 'OUT_OF_STOCK');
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

  _deductInventory(order) {
    if (this._consumeOrderReservation(order.id)) {
      return;
    }
    const needed = this._getAggregatedItems(order.items);
    for (const [sku, qty] of needed.entries()) {
      const inv = this.inventory.get(sku);
      inv.stock -= qty;
    }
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

  async initiatePaymentSession(orderId, sessionId, options = {}) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new CheckoutError('Invalid sessionId', 400, 'INVALID_SESSION');
    }

    return this._withResourceLocks([`order:${orderId}`, `session:${orderId}`], async () => {
      const order = this._getOrderOrThrow(orderId);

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
        throw new CheckoutError(
          `Active payment session already exists for order ${orderId}`,
          409,
          'SESSION_CONFLICT'
        );
      }

      const lowerStatus = String(order.status).toLowerCase();
      const allowedStatuses = new Set(['pending_payment', 'pending']);
      if (!allowedStatuses.has(lowerStatus)) {
        throw new CheckoutError(
          `Cannot initiate payment session for order ${orderId} in status ${order.status}`,
          409,
          'SESSION_CONFLICT'
        );
      }

      const delayMs = Number(options?.delayMs ?? 0);
      if (delayMs > 0) {
        await this._sleep(delayMs);
      }

      const now = Date.now();
      this.sessions.set(orderId, {
        sessionId,
        status: 'active',
        createdAt: now,
      });

      order.updatedAt = now;
      order.paymentIntent = {
        ...(order.paymentIntent || {}),
        sessionId,
        status: 'initiated',
        amount: this._round2(order.total),
        currency: order.currency,
        createdAt: now,
      };

      return {
        success: true,
        orderId,
        sessionId,
        status: order.status,
      };
    });
  }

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

    const initialOrder = this._getOrderOrThrow(orderId);
    const lockKeys = [`order:${orderId}`, `session:${orderId}`];
    if (idempotencyKey) {
      lockKeys.push(`idemp:${orderId}:${idempotencyKey}`);
    }
    for (const item of initialOrder.items) {
      if (item?.sku) {
        lockKeys.push(`sku:${item.sku}`);
      }
    }
    if (giftCardCode) {
      lockKeys.push(`giftcard:${giftCardCode}`);
    }

    return this._withResourceLocks(lockKeys, async () => {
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

      if (cacheKey && this.idempotencyCache.has(cacheKey)) {
        const cached = this.idempotencyCache.get(cacheKey);
        return {
          ...cached,
          invoice: cached.invoice ? { ...cached.invoice } : null,
          idempotentReplay: true,
        };
      }

      const lowerStatus = String(order.status).toLowerCase();
      const confirmableStatuses = new Set([
        'pending_payment',
        'pending',
        'awaiting_3ds',
        'authorized',
      ]);
      if (!confirmableStatuses.has(lowerStatus)) {
        throw new CheckoutError(
          `Cannot confirm checkout for order ${orderId} in status ${order.status}`,
          422,
          'STATE_TRANSITION_INVALID'
        );
      }

      // If 3DS challenge is active and timestamp is provided, verify it hasn't expired
      const activeChallenge = this.threeDSChallenges.get(orderId);
      if (activeChallenge && timestamp !== undefined && timestamp !== null) {
        const currentMs = this._toMillis(timestamp);
        if (currentMs >= activeChallenge.expiresAt) {
          this._releaseOrderReservation(orderId);
          this.threeDSChallenges.delete(orderId);
          this.sessions.delete(orderId);
          order.status = activeChallenge.previousStatus || 'pending_payment';
          order.updatedAt = currentMs;
          order.paymentIntent = {
            ...(order.paymentIntent || {}),
            status: 'cancelled',
          };
          throw new CheckoutError(
            `3DS verification expired for order ${orderId}`,
            408,
            '3DS_TIMEOUT'
          );
        }
      }

      // Stale checkout total check
      if (expectedTotal !== undefined && expectedTotal !== null) {
        const expectedRounded = this._round2(Number(expectedTotal));
        const actualRounded = this._round2(order.total);
        if (Number.isNaN(expectedRounded) || expectedRounded !== actualRounded) {
          throw new CheckoutError(
            `Order total mismatch for ${orderId}: expected ${expectedTotal}, actual ${order.total}`,
            409,
            'STALE_CHECKOUT_TOTALS'
          );
        }
      }

      // Gift card validation
      let giftCard = null;
      let giftCardApplied = 0;
      let remainingGiftCardBalance = null;
      let chargedAmount = this._round2(order.total);
      const isGiftCardMethod =
        !paymentMethod || String(paymentMethod).toUpperCase() === 'GIFT_CARD';

      if (giftCardCode !== undefined && giftCardCode !== null) {
        giftCard = this.giftCards.get(giftCardCode);
        if (!giftCard) {
          throw new CheckoutError(`Invalid gift card code: ${giftCardCode}`, 404, 'INVALID_GIFT_CARD');
        }
        if (isGiftCardMethod && giftCard.balance < order.total) {
          throw new CheckoutError(
            `Insufficient gift card balance for ${giftCardCode}: balance ${giftCard.balance}, total ${order.total}`,
            402,
            'INSUFFICIENT_GIFT_CARD_BALANCE'
          );
        }
        giftCardApplied = this._round2(Math.min(giftCard.balance, order.total));
        remainingGiftCardBalance = this._round2(giftCard.balance - giftCardApplied);
        chargedAmount = this._round2(order.total - giftCardApplied);
      } else if (paymentMethod && String(paymentMethod).toUpperCase() === 'GIFT_CARD') {
        throw new CheckoutError(
          'Gift card code is required when paymentMethod is GIFT_CARD',
          400,
          'INSUFFICIENT_GIFT_CARD_BALANCE'
        );
      }

      // Payment method validation against configured methods (if present)
      if (
        paymentMethod &&
        this.paymentMethods.length > 0 &&
        String(paymentMethod).toUpperCase() !== 'GIFT_CARD'
      ) {
        const methodObj = this.paymentMethods.find(
          (m) => m.id === paymentMethod || m.name === paymentMethod
        );
        if (!methodObj) {
          throw new CheckoutError(
            `Unsupported payment method: ${paymentMethod}`,
            400,
            'UNSUPPORTED_PAYMENT_METHOD'
          );
        }
        const country = order.shippingCountry || order.country;
        if (country || order.currency) {
          const countryOk =
            !country ||
            !methodObj.allowedCountries ||
            methodObj.allowedCountries.some(
              (c) => c === '*' || c === 'ALL' || c.toLowerCase() === String(country).toLowerCase()
            );
          const currencyOk =
            !order.currency ||
            !methodObj.allowedCurrencies ||
            methodObj.allowedCurrencies.some(
              (c) =>
                c === '*' ||
                c === 'ALL' ||
                c.toLowerCase() === String(order.currency).toLowerCase()
            );
          const totalOk =
            typeof methodObj.maxTotal !== 'number' || order.total <= methodObj.maxTotal;
          if (!countryOk || !currencyOk || !totalOk) {
            throw new CheckoutError(
              `Payment method ${paymentMethod} is not eligible for order ${orderId}`,
              400,
              'INELIGIBLE_PAYMENT_METHOD'
            );
          }
        }
      }

      // Cash change is always 0 for gift cards and non-cash methods
      const cashChange = 0;

      // Inventory validation (must pass for ALL items before any mutation)
      this._validateAndCheckInventory(order);

      // All validations passed -> mutate state atomically
      const actionTime = timestamp !== undefined && timestamp !== null ? timestamp : Date.now();
      const actualChargeNow = captureImmediately ? chargedAmount : 0;

      if (giftCard && giftCardApplied > 0) {
        giftCard.balance = remainingGiftCardBalance;
      }

      let invoice = null;

      if (captureImmediately) {
        this._deductInventory(order);
        this.threeDSChallenges.delete(orderId);
        this.sessions.delete(orderId);

        order.status = 'processing';
        order.updatedAt = actionTime;
        order.paymentIntent = {
          ...(order.paymentIntent || {}),
          id: order.paymentIntent?.id || `pi_${orderId}_${Date.now()}`,
          paymentMethod: paymentMethod || (giftCardCode ? 'GIFT_CARD' : 'default'),
          amount: this._round2(order.total),
          chargedAmount,
          status: 'captured',
          captured: true,
          capturedAt: actionTime,
        };

        const currentCount = this.chargeCounts.get(orderId) || 0;
        this.chargeCounts.set(orderId, currentCount + 1);

        invoice = {
          orderId,
          state: 'paid',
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

        order.status = 'authorized';
        order.updatedAt = actionTime;
        order.paymentIntent = {
          ...(order.paymentIntent || {}),
          id: order.paymentIntent?.id || `pi_${orderId}_${Date.now()}`,
          paymentMethod: paymentMethod || (giftCardCode ? 'GIFT_CARD' : 'default'),
          amount: this._round2(order.total),
          chargedAmount: 0,
          status: 'authorized',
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

  getAvailablePaymentMethods({ country, currency, total } = {}) {
    const eligible = this.paymentMethods.filter((method) =>
      this._isMethodEligible(method, { country, currency, total })
    );
    return {
      status: 200,
      methods: eligible.map((m) => m.id),
    };
  }

  updateShippingAddress(orderId, newState, freshShippingRate) {
    const order = this._getOrderOrThrow(orderId);

    const lowerStatus = String(order.status).toLowerCase();
    const immutableStatuses = new Set([
      'processing',
      'paid',
      'shipped',
      'delivered',
      'complete',
      'completed',
      'cancelled',
      'refunded',
    ]);
    if (immutableStatuses.has(lowerStatus)) {
      throw new CheckoutError(
        `Cannot update shipping address for order in status ${order.status}`,
        422,
        'STATE_TRANSITION_INVALID'
      );
    }

    if (!newState || typeof newState !== 'string') {
      throw new CheckoutError('Invalid shipping state', 400, 'INVALID_SHIPPING_STATE');
    }

    let nextShippingCost = 0;
    if (freshShippingRate !== undefined && freshShippingRate !== null) {
      const rateNum = Number(freshShippingRate);
      if (Number.isNaN(rateNum) || rateNum < 0) {
        throw new CheckoutError(
          `Invalid shipping rate: ${freshShippingRate}`,
          400,
          'INVALID_SHIPPING_RATE'
        );
      }
      nextShippingCost = this._round2(rateNum);
    }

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

  calculateMultiAddressTax(shipments) {
    if (!Array.isArray(shipments)) {
      throw new CheckoutError('Shipments must be an array', 400, 'INVALID_SHIPMENTS');
    }

    const perShipment = shipments.map((shipment) => {
      if (!shipment || typeof shipment.state !== 'string' || !shipment.state.trim()) {
        throw new CheckoutError('Each shipment must include a valid state', 400, 'INVALID_SHIPMENT');
      }
      const subtotal = Number(shipment.subtotal);
      if (Number.isNaN(subtotal) || subtotal < 0) {
        throw new CheckoutError(
          `Invalid shipment subtotal for state ${shipment.state}`,
          400,
          'INVALID_SUBTOTAL'
        );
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

  async start3DSChallenge(orderId, { timeoutMinutes = 15, startedAt = Date.now() } = {}) {
    const timeoutNum = Number(timeoutMinutes);
    if (Number.isNaN(timeoutNum) || timeoutNum <= 0) {
      throw new CheckoutError(
        `Invalid 3DS timeoutMinutes: ${timeoutMinutes}`,
        400,
        'INVALID_3DS_TIMEOUT'
      );
    }
    const startedAtMs = this._toMillis(startedAt);

    const initialOrder = this._getOrderOrThrow(orderId);
    const lockKeys = [`order:${orderId}`];
    for (const item of initialOrder.items) {
      if (item?.sku) {
        lockKeys.push(`sku:${item.sku}`);
      }
    }

    return this._withResourceLocks(lockKeys, async () => {
      const order = this._getOrderOrThrow(orderId);
      const lowerStatus = String(order.status).toLowerCase();
      const allowedStatuses = new Set(['pending_payment', 'pending']);
      if (!allowedStatuses.has(lowerStatus)) {
        throw new CheckoutError(
          `Cannot start 3DS challenge for order ${orderId} in status ${order.status}`,
          422,
          'STATE_TRANSITION_INVALID'
        );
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

      order.status = 'awaiting_3ds';
      order.updatedAt = startedAtMs;
      order.paymentIntent = {
        ...(order.paymentIntent || {}),
        status: 'requires_action',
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

  async handle3DSTimeout(orderId, currentTime = Date.now()) {
    const currentMs = this._toMillis(currentTime);
    const initialOrder = this._getOrderOrThrow(orderId);
    const lockKeys = [`order:${orderId}`, `session:${orderId}`];
    for (const item of initialOrder.items) {
      if (item?.sku) {
        lockKeys.push(`sku:${item.sku}`);
      }
    }

    return this._withResourceLocks(lockKeys, async () => {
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

        order.status = challenge.previousStatus || 'pending_payment';
        order.updatedAt = currentMs;
        order.paymentIntent = {
          ...(order.paymentIntent || {}),
          status: 'cancelled',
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

  transitionOrderStatus(orderId, newStatus) {
    const order = this._getOrderOrThrow(orderId);
    if (!newStatus || typeof newStatus !== 'string') {
      throw new CheckoutError('Invalid target status', 422, 'STATE_TRANSITION_INVALID');
    }

    const currentLower = String(order.status).toLowerCase();
    const targetLower = newStatus.trim().toLowerCase();

    const validTransitions = {
      pending_payment: ['awaiting_3ds', 'authorized', 'processing', 'paid', 'cancelled', 'failed'],
      pending: ['awaiting_3ds', 'authorized', 'processing', 'paid', 'cancelled', 'failed'],
      awaiting_3ds: ['pending_payment', 'pending', 'authorized', 'processing', 'paid', 'cancelled', 'failed'],
      authorized: ['processing', 'paid', 'cancelled', 'voided', 'failed'],
      processing: ['paid', 'shipped', 'delivered', 'complete', 'completed', 'cancelled', 'refunded'],
      paid: ['processing', 'shipped', 'delivered', 'complete', 'completed', 'refunded'],
      shipped: ['delivered', 'complete', 'completed', 'refunded'],
      delivered: ['complete', 'completed', 'refunded'],
      complete: [],
      completed: [],
      cancelled: [],
      refunded: [],
      voided: [],
      failed: ['pending_payment', 'pending', 'cancelled'],
    };

    const allowedNext = validTransitions[currentLower];
    if (!allowedNext || !allowedNext.includes(targetLower)) {
      throw new CheckoutError(
        `Invalid status transition from ${order.status} to ${newStatus}`,
        422,
        'STATE_TRANSITION_INVALID'
      );
    }

    if (['cancelled', 'failed', 'voided', 'pending_payment', 'pending'].includes(targetLower)) {
      this._releaseOrderReservation(orderId);
      this.threeDSChallenges.delete(orderId);
      if (targetLower !== 'pending_payment' && targetLower !== 'pending') {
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
