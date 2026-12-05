# Add batch edits, tracked positions and undo history to the review editor

Review comments point into a document while a formatter supplies batches of replacements. Upgrade the local editor so it can apply one batch as an undoable operation and keep the comment positions usable. The existing single replacement API must still work.

Export `createEditor(text, marks = [])` from `src/editor.js`. Initial inputs are valid. A mark is `{id, at, affinity}` with a unique nonempty string ID and affinity `left` or `right`. Preserve input order. Positions and edit ranges use JavaScript UTF-16 code units. Text and inserted strings contain well-formed Unicode. An endpoint between the two units of a surrogate pair is invalid. There is no other grapheme segmentation.

The editor exposes these synchronous methods.

- `snapshot()` returns `{text, marks, canUndo, canRedo}`. Expose detached mark records and a detached array. Treat caller-supplied marks and edits as values.
- `apply(edits)` takes an array of `{start,end,text}`. Ranges are half-open offsets into the *same original document*. Inputs may arrive in any order. Reject a noninteger endpoint, an out-of-range or reversed range, a split surrogate pair, overlapping ranges, or two edits starting at the same offset. An insertion strictly inside another range counts as overlap. Touching ranges with distinct starts are valid. Input records have the indicated fields and replacement text is always a string.
- Validate every edit and the relationships in the entire batch before making any changes. Return `invalid` for rejected batches. After validation, discard edits that replace a slice with exactly the same text, including empty insertions.
- Apply the remaining replacements from highest start to lowest. For each replacement, let `a` and `b` be its start and end, and let `n` be the inserted UTF-16 length. For a mark strictly before `a`, keep its position. For a mark strictly after `b`, add `n - (b-a)`. At the end of a nonempty removed span (position `b > a`) place the mark at `a+n` regardless of affinity. For all remaining affected marks, including two affinities at an insertion point, left goes to `a` and right goes to `a+n`. Apply this rule successively even at touching boundaries.
- Compare the resulting text and mark positions to the starting state. If both are unchanged, return `unchanged` and preserve undo and redo history. Otherwise record one history step, clear redo, and return `applied`. `replace(start,end,text)` is the existing single-edit convenience method and returns the same result as a one-element batch.
- `undo()` and `redo()` restore the exact text and mark positions of one whole successful batch, including marks that collapsed at a deletion. Each returns true when it changed state and false when there was no step. An invalid or unchanged edit after undo must preserve the available redo step. Separate editors have separate histories. An example on text `abcd` changes `b` to `XY` and inserts `!` at offset 3, producing `aXYc!d` in one step.

Edit only src/. Keep the library dependency-free. Run npm test and report changed files, validation and remaining risks.
