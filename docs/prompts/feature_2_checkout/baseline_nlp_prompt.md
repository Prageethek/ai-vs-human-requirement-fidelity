Implement a complete, production-ready Node.js module (`checkoutService.js`) for an E-Commerce Checkout & Payment Processing Engine.

The module must handle the entire checkout and payment lifecycle cleanly using in-memory data structures (supporting async/Promise-based concurrency simulation) and export clean functions/classes so it can be tested via Jest.

Core Requirements to Implement:

1. Checkout Session & Payment Initiation: Allow a user to initiate checkout and process payment for a given order, supporting multiple payment methods (e.g., Card/Stripe, Cash on Delivery, Gift Card) filtered by country, currency, and order limits.
2. Concurrency & Stock Safety: Ensure safe inventory deduction during concurrent checkouts so stock is never oversold, and prevent duplicate payments if a user submits the same checkout or payment request multiple times.
3. Tax & Shipping Calculation: Recalculate taxes and shipping fees dynamically if the shipping address or cart contents change before payment confirmation.
4. Payment Verification & Timeout Handling: Support 3DS/OTP payment confirmation flows, handling expired challenges by cancelling the payment intent and reverting the order state safely.
5. Order Lifecycle & Invoicing: Automatically generate a paid invoice and update the order status upon successful payment capture, while enforcing valid order state transitions (e.g., preventing completed orders from reverting to processing).

Provide clean, modular, runnable JavaScript (CommonJS `module.exports`) with proper error handling and descriptive error codes.
