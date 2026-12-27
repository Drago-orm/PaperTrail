// Update the current deep link without adding a history entry for every edit.
export function replaceHash(hash: string) {
  if (location.hash === hash) return
  history.replaceState(history.state, '', hash)
  window.dispatchEvent(new HashChangeEvent('hashchange'))
}
