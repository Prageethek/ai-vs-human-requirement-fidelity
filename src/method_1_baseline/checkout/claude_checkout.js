"use strict";

// ─── Valid order-status state machine ─────────────────────────────────────────

const VALID_STATUS_TRANSITIONS = {
  pending: ["awaiting_payment", "cancelled"],
  awaiting_payment: ["confirmed", "cancelled", "3ds_pending"],
  "3ds_pending": ["confirmed", "awaiting_payment", "cancelled"],
  confirmed: ["processing", "shipped", "cancelled"],
  processing: ["shipped", "cancelled"],
  shipped: ["delivered"],
  delivered: [],
  cancelled: [],
};

// ─────────────────────────────────────────────────────────────────────────────

class CheckoutEngine {
  /**
   * @param {Object} initialState
   * @param {Object}  [initialState.inventory]      { [sku]: { stock, price } }
   * @param {Object}  [initialState.orders]         { [orderId]: Order }
   * @param {Object}  [initialState.giftCards]      { [code]: { balance } }
   * @param {Array}   [initialState.paymentMethods] PaymentMethod[]
   * @param {Object}  [initialState.taxRates]       { [state]: rate }
   */
  constructor(initialState = {}) {
    // ── Core domain state ──────────────────────────────────────────────────
    this._inventory = {}; // { [sku]:     { stock: number, price: number } }
    this._orders = {}; // { [orderId]: Order }
    this._giftCards = {}; // { [code]:    { balance: number } }
    this._paymentMethods = []; // PaymentMethod[]
    this._taxRates = {}; // { [state]:   number }

    // ── Operational / transient state ──────────────────────────────────────
    this._sessions = {}; // { [sessionId]: { orderId, createdAt } }
    this._idempotencyCache = {}; // { [key]: result }
    this._reservedStock = {}; // { [sku]: number } — soft-reserved, not yet deducted
    this._invoices = {}; // { [orderId]: Invoice[] }
    this._chargeCounts = {}; // { [orderId]: number }
    this._challengeRegistry = {}; // { [orderId]: { timeoutMinutes, startedAt } }
    this._processingLocks = new Set(); // Set<orderId> — in-flight confirmations

    this._initializeState(initialState);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Initialization
  // ══════════════════════════════════════════════════════════════════════════

  _initializeState({
    inventory = {},
    orders = {},
    giftCards = {},
    paymentMethods = [],
    taxRates = {},
  } = {}) {
    // Inventory
    for (const [sku, data] of Object.entries(inventory)) {
      this._inventory[sku] = {
        stock: Number(data.stock),
        price: Number(data.price),
      };
      this._reservedStock[sku] = 0;
    }

    // Orders
    for (const [orderId, order] of Object.entries(orders)) {
      this._orders[orderId] = {
        id: order.id || orderId,
        status: order.status || "pending",
        items: (order.items || []).map((i) => ({ ...i })),
        subtotal: Number(order.subtotal || 0),
        tax: Number(order.tax || 0),
        shippingCost: Number(order.shippingCost || 0),
        total: Number(order.total || 0),
        shippingState: order.shippingState || null,
        currency: order.currency || "USD",
        paymentIntent: order.paymentIntent || null,
        updatedAt: order.updatedAt || null,
      };
      this._chargeCounts[orderId] = 0;
      this._invoices[orderId] = [];
    }

    // Gift cards
    for (const [code, card] of Object.entries(giftCards)) {
      this._giftCards[code] = { balance: Number(card.balance) };
    }

    // Payment methods
    this._paymentMethods = paymentMethods.map((m) => ({
      id: m.id,
      name: m.name,
      allowedCountries: Array.isArray(m.allowedCountries)
        ? [...m.allowedCountries]
        : [],
      allowedCurrencies: Array.isArray(m.allowedCurrencies)
        ? [...m.allowedCurrencies]
        : [],
      maxTotal:
        m.maxTotal !== undefined && m.maxTotal !== null
          ? Number(m.maxTotal)
          : Infinity,
    }));

    // Tax rates
    this._taxRates = { ...taxRates };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Private helpers
  // ══════════════════════════════════════════════════════════════════════════

  /** Round to 2 decimal places with standard arithmetic rounding. */
  _round(n) {
    return Math.round(n * 100) / 100;
  }

  /** Retrieve an order or throw a descriptive error. */
  _requireOrder(orderId) {
    const order = this._orders[orderId];
    if (!order) throw new Error(`Order not found: '${orderId}'.`);
    return order;
  }

  /** Lazily initialise reserved-stock counter for an SKU. */
  _ensureReservedEntry(sku) {
    if (this._reservedStock[sku] === undefined) {
      this._reservedStock[sku] = 0;
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 1 — initiatePaymentSession
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Open (or re-open) a payment session for an order.
   *
   * @param {string} orderId
   * @param {string} sessionId
   * @param {Object} [options]
   * @param {number} [options.delayMs]
   * @returns {{ success: true, orderId, sessionId, status }}
   */
  async initiatePaymentSession(orderId, sessionId, options = {}) {
    const { delayMs } = options;

    if (typeof delayMs === "number" && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const order = this._requireOrder(orderId);

    this._sessions[sessionId] = {
      orderId,
      sessionId,
      createdAt: new Date().toISOString(),
    };

    return { success: true, orderId, sessionId, status: order.status };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 2 — confirmCheckout
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Confirm checkout and optionally capture payment.
   *
   * Guards:
   *   - Idempotency  : same key → replay cached result, no side-effects.
   *   - Concurrency  : same orderId in-flight → reject duplicate.
   *   - Status       : only pending / awaiting_payment / 3ds_pending.
   *   - Total parity : if expectedTotal supplied it must match order.total.
   *   - Inventory    : sufficient unreserved stock (or pre-reserved via 3DS).
   *   - Gift card    : partially or fully cover the total; deduct balance.
   *
   * @param {string} orderId
   * @param {Object} [paymentPayload]
   * @returns {{ success, orderId, status, invoice, idempotentReplay, chargedAmount,
   *             remainingGiftCardBalance, cashChange }}
   */
  async confirmCheckout(orderId, paymentPayload = {}) {
    const {
      idempotencyKey,
      paymentMethod,
      expectedTotal,
      giftCardCode,
      captureImmediately = true,
      timestamp,
      delayMs,
    } = paymentPayload;

    // ── 1. Idempotency fast-path ──────────────────────────────────────────
    if (
      idempotencyKey != null &&
      this._idempotencyCache[idempotencyKey] !== undefined
    ) {
      return {
        ...this._idempotencyCache[idempotencyKey],
        idempotentReplay: true,
      };
    }

    // ── 2. Concurrency guard ──────────────────────────────────────────────
    if (this._processingLocks.has(orderId)) {
      throw new Error(
        `Order '${orderId}' is already being processed. Concurrent confirmation rejected.`,
      );
    }
    this._processingLocks.add(orderId);

    try {
      // ── 3. Simulated async latency ──────────────────────────────────────
      if (typeof delayMs === "number" && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      const order = this._requireOrder(orderId);

      // ── 4. Status guard ─────────────────────────────────────────────────
      const confirmable = new Set([
        "pending",
        "awaiting_payment",
        "3ds_pending",
      ]);
      if (!confirmable.has(order.status)) {
        throw new Error(
          `Cannot confirm order '${orderId}': current status is '${order.status}'.`,
        );
      }

      const wasInThreeDS = order.status === "3ds_pending";

      // ── 5. Total parity check ───────────────────────────────────────────
      if (expectedTotal !== undefined && expectedTotal !== null) {
        if (this._round(Number(expectedTotal)) !== this._round(order.total)) {
          throw new Error(
            `Total mismatch for order '${orderId}': ` +
              `expected ${expectedTotal}, order total is ${order.total}.`,
          );
        }
      }

      // ── 6. Inventory validation (two-phase: check then commit) ──────────
      for (const { sku, qty } of order.items) {
        const inv = this._inventory[sku];
        if (!inv) throw new Error(`SKU '${sku}' not found in inventory.`);

        this._ensureReservedEntry(sku);

        if (!wasInThreeDS) {
          // Fresh checkout: unreserved stock must cover the item quantity.
          const available = inv.stock - this._reservedStock[sku];
          if (available < qty) {
            throw new Error(
              `Insufficient stock for SKU '${sku}': need ${qty}, available ${available}.`,
            );
          }
        }
        // 3DS path: stock was validated and reserved in start3DSChallenge; safe to commit.
      }

      // Commit inventory
      for (const { sku, qty } of order.items) {
        const inv = this._inventory[sku];

        if (wasInThreeDS) {
          // Release soft reservation, then permanently deduct.
          this._reservedStock[sku] = Math.max(
            0,
            this._reservedStock[sku] - qty,
          );
        }

        inv.stock -= qty;
      }

      // Clean up challenge record when coming through 3DS path.
      if (wasInThreeDS) {
        delete this._challengeRegistry[orderId];
      }

      // ── 7. Gift-card payment ─────────────────────────────────────────────
      let chargedAmount = this._round(order.total);
      let remainingGiftCardBalance = null;
      const cashChange = 0; // Cash-tender amount not in payload spec; always 0.

      if (giftCardCode != null) {
        const card = this._giftCards[giftCardCode];
        if (!card) throw new Error(`Gift card '${giftCardCode}' not found.`);

        // Apply as much of the gift-card balance as possible (partial coverage allowed).
        const applied = this._round(Math.min(card.balance, order.total));
        card.balance = this._round(card.balance - applied);
        chargedAmount = this._round(order.total - applied);
        remainingGiftCardBalance = card.balance;
      }

      // ── 8. Update order ──────────────────────────────────────────────────
      const now = new Date().toISOString();

      order.status = "confirmed";
      order.updatedAt = now;
      order.paymentIntent = {
        paymentMethod: paymentMethod || null,
        captureStatus: captureImmediately ? "captured" : "authorized",
        chargedAmount,
        giftCardCode: giftCardCode || null,
        requestTimestamp: timestamp || now,
        capturedAt: captureImmediately ? now : null,
      };

      // ── 9. Invoice & charge tracking ─────────────────────────────────────
      let invoice = null;

      if (captureImmediately) {
        this._chargeCounts[orderId] = (this._chargeCounts[orderId] || 0) + 1;

        invoice = {
          orderId,
          state: order.shippingState || "unknown",
          amount: order.total,
          createdAt: now,
        };

        if (!Array.isArray(this._invoices[orderId])) {
          this._invoices[orderId] = [];
        }
        this._invoices[orderId].push(invoice);
      }

      // ── 10. Build result & cache for idempotency ─────────────────────────
      const result = {
        success: true,
        orderId,
        status: order.status,
        invoice,
        idempotentReplay: false,
        chargedAmount,
        remainingGiftCardBalance,
        cashChange,
      };

      if (idempotencyKey != null) {
        // Store a snapshot; the replay will override idempotentReplay → true.
        this._idempotencyCache[idempotencyKey] = { ...result };
      }

      return result;
    } finally {
      // Always release the concurrency lock, even on failure.
      this._processingLocks.delete(orderId);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 3 — getAvailablePaymentMethods
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Filter payment methods for the given country, currency, and order total.
   *
   * @param {{ country: string, currency: string, total: number }}
   * @returns {{ status: 200, methods: string[] }}
   */
  getAvailablePaymentMethods({ country, currency, total }) {
    const eligible = this._paymentMethods
      .filter((m) => {
        // Country filter (empty list = unrestricted)
        if (
          m.allowedCountries.length > 0 &&
          !m.allowedCountries.includes(country)
        ) {
          return false;
        }
        // Currency filter (empty list = unrestricted)
        if (
          m.allowedCurrencies.length > 0 &&
          !m.allowedCurrencies.includes(currency)
        ) {
          return false;
        }
        // Max-total cap (Infinity = unrestricted)
        if (isFinite(m.maxTotal) && total > m.maxTotal) {
          return false;
        }
        return true;
      })
      .map((m) => m.id);

    return { status: 200, methods: eligible };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 4 — updateShippingAddress
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Synchronously update the shipping destination and recompute tax + total.
   * Invalidates any cached shipping-rate hint stored on the order.
   *
   * @param {string} orderId
   * @param {string} newState         Destination state name (must be in taxRates or rate defaults 0)
   * @param {number} freshShippingRate New shipping cost
   * @returns {Order}                  Updated order snapshot
   */
  updateShippingAddress(orderId, newState, freshShippingRate) {
    const order = this._requireOrder(orderId);

    order.shippingState = newState;
    order.shippingCost = Number(freshShippingRate);

    const taxRate =
      this._taxRates[newState] !== undefined ? this._taxRates[newState] : 0;

    order.tax = this._round(order.subtotal * taxRate);
    order.total = this._round(order.subtotal + order.tax + order.shippingCost);
    order.updatedAt = new Date().toISOString();

    // Invalidate cached shipping hint (guard against stale upstream quotes).
    delete order._cachedShippingRate;

    return { ...order, items: order.items.map((i) => ({ ...i })) };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 5 — calculateMultiAddressTax
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Compute per-shipment and aggregate tax for a split-shipment order.
   *
   * @param {Array<{ state: string, subtotal: number }>} shipments
   * @returns {{ perShipment: Array<{ state, tax }>, totalTax: number }}
   */
  calculateMultiAddressTax(shipments) {
    if (!Array.isArray(shipments)) {
      throw new Error("calculateMultiAddressTax: shipments must be an array.");
    }

    const perShipment = shipments.map(({ state, subtotal }) => {
      const rate =
        this._taxRates[state] !== undefined ? this._taxRates[state] : 0;
      return { state, tax: this._round(Number(subtotal) * rate) };
    });

    const totalTax = this._round(
      perShipment.reduce((sum, s) => sum + s.tax, 0),
    );

    return { perShipment, totalTax };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 6 — start3DSChallenge
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Enter the 3DS challenge flow: reserve inventory and move order to '3ds_pending'.
   *
   * @param {string} orderId
   * @param {{ timeoutMinutes: number, startedAt: Date|string }} opts
   */
  async start3DSChallenge(orderId, { timeoutMinutes, startedAt }) {
    const order = this._requireOrder(orderId);

    // Only pending or awaiting_payment orders can enter 3DS.
    if (!["pending", "awaiting_payment"].includes(order.status)) {
      throw new Error(
        `Cannot start 3DS challenge for order '${orderId}' in status '${order.status}'.`,
      );
    }

    if (!timeoutMinutes || Number(timeoutMinutes) <= 0) {
      throw new Error(
        "start3DSChallenge: timeoutMinutes must be a positive number.",
      );
    }

    // ── Validate inventory before touching any state (all-or-nothing) ──────
    for (const { sku, qty } of order.items) {
      const inv = this._inventory[sku];
      if (!inv) throw new Error(`SKU '${sku}' not found in inventory.`);

      this._ensureReservedEntry(sku);
      const available = inv.stock - this._reservedStock[sku];

      if (available < qty) {
        throw new Error(
          `Insufficient stock to reserve for SKU '${sku}': need ${qty}, available ${available}.`,
        );
      }
    }

    // ── Soft-reserve inventory ────────────────────────────────────────────
    for (const { sku, qty } of order.items) {
      this._reservedStock[sku] += qty;
    }

    // ── Register challenge ────────────────────────────────────────────────
    this._challengeRegistry[orderId] = {
      timeoutMinutes: Number(timeoutMinutes),
      startedAt: startedAt instanceof Date ? startedAt : new Date(startedAt),
    };

    // ── Transition order status ───────────────────────────────────────────
    order.status = "3ds_pending";
    order.updatedAt = new Date().toISOString();

    return { success: true, orderId, status: order.status };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 7 — handle3DSTimeout
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Check whether the 3DS window has expired and perform rollback if so.
   *
   * @param {string}     orderId
   * @param {Date|string} currentTime  The reference "now" to compare against.
   * @returns {{ expired: boolean, orderId, status }}
   */
  async handle3DSTimeout(orderId, currentTime) {
    const order = this._requireOrder(orderId);
    const challenge = this._challengeRegistry[orderId];

    // No active challenge or order no longer in 3DS state.
    if (!challenge || order.status !== "3ds_pending") {
      if (challenge && order.status !== "3ds_pending") {
        // Stale record — clean up.
        delete this._challengeRegistry[orderId];
      }
      return { expired: false, orderId, status: order.status };
    }

    const startMs = new Date(challenge.startedAt).getTime();
    const nowMs =
      currentTime instanceof Date
        ? currentTime.getTime()
        : new Date(currentTime).getTime();
    const limitMs = challenge.timeoutMinutes * 60 * 1000;

    if (nowMs - startMs < limitMs) {
      // Challenge still active.
      return { expired: false, orderId, status: order.status };
    }

    // ── Timeout: release reservations and roll back order status ──────────
    for (const { sku, qty } of order.items) {
      this._ensureReservedEntry(sku);
      this._reservedStock[sku] = Math.max(0, this._reservedStock[sku] - qty);
    }

    order.status = "awaiting_payment";
    order.updatedAt = new Date().toISOString();
    delete this._challengeRegistry[orderId];

    return { expired: true, orderId, status: order.status };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Method 8 — transitionOrderStatus
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Move an order to a new lifecycle status, enforcing the state machine.
   *
   * @param {string} orderId
   * @param {string} newStatus
   * @returns {{ success: true, orderId, status }}
   * @throws {Error} if the transition is not permitted.
   */
  transitionOrderStatus(orderId, newStatus) {
    const order = this._requireOrder(orderId);
    const allowed = VALID_STATUS_TRANSITIONS[order.status] || [];

    if (!allowed.includes(newStatus)) {
      throw new Error(
        `Invalid status transition: '${order.status}' → '${newStatus}' ` +
          `for order '${orderId}'. Allowed: [${allowed.join(", ")}].`,
      );
    }

    order.status = newStatus;
    order.updatedAt = new Date().toISOString();

    return { success: true, orderId, status: order.status };
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  Read / Inspection methods (for automated testing)
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Return a shallow-cloned order object (items deep-copied).
   * @returns {Order|undefined}
   */
  getOrder(orderId) {
    const order = this._orders[orderId];
    if (!order) return undefined;
    return {
      ...order,
      items: order.items.map((i) => ({ ...i })),
    };
  }

  /**
   * Available (unreserved) stock for a SKU.
   * @returns {number}
   */
  getAvailableStock(sku) {
    const inv = this._inventory[sku];
    if (!inv) return 0;
    const reserved = this._reservedStock[sku] || 0;
    return Math.max(0, inv.stock - reserved);
  }

  /**
   * Soft-reserved (temporarily held) stock for a SKU.
   * @returns {number}
   */
  getReservedStock(sku) {
    return this._reservedStock[sku] || 0;
  }

  /**
   * Current gift-card balance, rounded to 2 decimal places.
   * @returns {number}
   */
  getGiftCardBalance(cardCode) {
    const card = this._giftCards[cardCode];
    if (!card) return 0;
    return this._round(card.balance);
  }

  /**
   * All invoices generated for an order.
   * @returns {Array<{ orderId, state, amount, createdAt }>}
   */
  getInvoices(orderId) {
    const list = this._invoices[orderId];
    return Array.isArray(list) ? list.map((inv) => ({ ...inv })) : [];
  }

  /**
   * Number of times payment was actually captured for an order.
   * @returns {number}
   */
  getChargeCount(orderId) {
    return this._chargeCounts[orderId] || 0;
  }
}

module.exports = { CheckoutEngine };
