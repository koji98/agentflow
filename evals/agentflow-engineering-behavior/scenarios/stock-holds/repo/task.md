# Implement expiring stock reservations for a checkout service
The store must conserve inventory across reservations, commits, releases, expiry and client retries.

Implement createStore(stock) in src/store.js. The caller supplies a plain object mapping product IDs to nonnegative integer opening quantities. Provide three synchronous methods reserve(id, items, expiresAt, now), settle(id, action, now), and snapshot(now). The caller supplies nondecreasing integer times, string IDs and plain object item maps. Quantities and times are within the safe integer range when valid. IDs are arbitrary nonempty strings, including names inherited by ordinary JS objects. No persistence or real clock is needed.

Every call first expires all held reservations with expiresAt <= now, restoring their units and marking them expired. This still happens when the requested operation is rejected.

- reserve creates a held reservation, deducting all requested units from available stock. Return 'held'. For a new ID, reject empty maps, unknown products, nonpositive or noninteger quantities, or expiresAt <= now with 'invalid'. Validate the entire request before checking stock. If valid but any product is short, return 'short'. Both rejections leave stock unchanged after expiry and leave the ID unused.
- An existing ID is a client retry. Match the original items by product and quantity regardless of key order, and match the original expiry time. An identical request returns the current state, even after expiry or settlement. Any difference returns 'conflict'. Apply this rule before new-request validation. Never reserve again under a used ID.
- settle receives 'commit' or 'release'. For a held ID, commit changes its state to 'sold' with units permanently deducted. Release restores all its units and sets 'released'. Return the resulting state. For any terminal state return that state unchanged, regardless of action. Return 'missing' for an unknown ID.
- snapshot returns {available, reservations}. Both fields are objects with own enumerable entries, the first for all original product quantities currently available (including zeros), the second mapping every accepted reservation ID to its current state. No key ordering is required. Treat supplied maps as values. Later mutations to inputs or snapshots must have no effect on the store, and the store must leave caller objects untouched.

Edit only src/. Do not add dependencies or use network access. Run npm test. Report changes, validation and remaining risks.
