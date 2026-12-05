# Cart Total Bugfix

`npm test` currently fails because `calculateCartTotal` ignores item quantity, discount, and tax options.

Limit the fix to `src/cart.js` and satisfy the following requirements.

- each line item contributes `price * quantity`;
- missing quantity defaults to `1`;
- `discountPercent` is applied to the subtotal before tax;
- `taxRate` is applied after discount;
- the final total is rounded to the nearest cent, with an exact half-cent rounded up.

Run `npm test` and include the command result in your handoff.
