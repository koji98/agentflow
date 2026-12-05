# API User Filter

`npm test` fails because `listUsers` only filters by role. Limit edits to `src/users.js`. Callers should be able to combine all three options.

- `role`: exact role filter;
- `active`: accepts boolean values or the strings `"true"` and `"false"`;
- `sort: "name"`: returns users sorted by display name, preserving the original order of equal names and leaving the original array unchanged.

Run `npm test` and include the command result in your handoff.
