// Current editor handles one untracked replacement. Formatters need atomic batches.
export function createEditor(initialText) {
  let text = initialText;
  return {
    snapshot() {
      return { text };
    },
    replace(start, end, inserted) {
      text = text.slice(0, start) + inserted + text.slice(end);
      return 'applied';
    },
  };
}
