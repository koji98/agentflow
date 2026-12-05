# Frontend Tabs Reducer

`npm test` fails because closing tabs leaves stale selection state.

Limit edits to `src/tabs.js` and satisfy the following requirements.

- closing a non-selected tab removes it and preserves the selected tab;
- closing the selected tab selects the next tab when possible, otherwise the previous tab;
- closing the final tab leaves `selectedId` as `null`;
- reducer operations do not mutate the previous state.

Run `npm test` and include the command result in your handoff.
