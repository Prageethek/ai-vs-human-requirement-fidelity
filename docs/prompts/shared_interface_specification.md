--- REQUIRED MODULE INTERFACE CONTRACT (CommonJS) ---
Export a class named `CheckoutEngine` via `module.exports = { CheckoutEngine }`.

Constructor:

- `new CheckoutEngine(initialState = {})`
  Accepts optional seed data:
  - `inventory`: { [sku]: { stock: number, price: number } }
  - `orders`: { [orderId]: { id, status, items: [{ sku, qty, price }], subtotal, tax, shippingCost, total, shippingState, currency } }
  - `giftCards`: { [cardCode]: { balance: number } }
  - `paymentMethods`: Array<{ id: string, name: string, allowedCountries: string[], allowedCurrencies: string[], maxTotal: number }>
  - `taxRates`: { [stateName]: number } (e.g., { California: 0.085, Oregon: 0.0 })

Required Methods:

1. `async initiatePaymentSession(orderId, sessionId, options = {})`
   - Supports optional `options.delayMs` (number) to simulate async I/O latency.
   - Returns `{ success: true, orderId, sessionId, status }`.
2. `async confirmCheckout(orderId, paymentPayload = {})`
   - `paymentPayload` supports: `{ idempotencyKey, paymentMethod, expectedTotal, giftCardCode, captureImmediately, timestamp, delayMs }`.
   - Returns `{ success: true, orderId, status, invoice, idempotentReplay, chargedAmount, remainingGiftCardBalance, cashChange }`.
3. `getAvailablePaymentMethods({ country, currency, total })`
   - Returns `{ status: 200, methods: string[] }` (array of eligible method IDs).
4. `updateShippingAddress(orderId, newState, freshShippingRate)`
   - Synchronously updates shipping state, recalculates tax & total, and invalidates cached shipping rate.
   - Returns updated order object.
5. `calculateMultiAddressTax(shipments)`
   - `shipments`: Array<{ state: string, subtotal: number }>.
   - Returns `{ perShipment: Array<{ state: string, tax: number }>, totalTax: number }`.
6. `async start3DSChallenge(orderId, { timeoutMinutes, startedAt })`
   - Moves order into 3DS challenge flow and temporarily reserves required inventory.
7. `async handle3DSTimeout(orderId, currentTime)`
   - Checks challenge expiration against `currentTime` and handles timeout rollback if expired.
8. `transitionOrderStatus(orderId, newStatus)`
   - Transitions order status if valid; throws error otherwise.

Required Read/Inspection Methods (for automated testing):

- `getOrder(orderId)` -> returns order object (including `status`, `tax`, `shippingCost`, `total`, `paymentIntent`, `updatedAt`)
- `getAvailableStock(sku)` -> returns number (available unreserved stock)
- `getReservedStock(sku)` -> returns number (temporarily reserved stock)
- `getGiftCardBalance(cardCode)` -> returns number (rounded to 2 decimals)
- `getInvoices(orderId)` -> returns Array<{ orderId, state, amount, createdAt }>
- `getChargeCount(orderId)` -> returns number (total times payment was actually captured for this order)
