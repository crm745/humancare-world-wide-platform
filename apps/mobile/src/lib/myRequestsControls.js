// My Requests: whether the search bar, the filter button and the status chips are shown. Pure (no React), so it can be unit-tested.
//
// They are hidden only when the person's requests have loaded and there are none at all: then there is nothing to search or filter, and
// the screen shows only its empty message. The decision uses the TOTAL (every request the person has), never what the search, the
// filters or a status chip leave, so "No requests match your filters" keeps the controls that can undo it.
// While the list has not loaded yet (the first load, or a first load that failed) nothing is known about the total, so the controls stay
// as they were: they never disappear while the requests are still loading.
//   rows     the loaded requests (undefined until the first answer arrives)
//   loading  true while the first load runs
export function showRequestControls({ rows, loading = false } = {}) {
  if (loading || !Array.isArray(rows)) return true;
  return rows.length > 0;
}

// The message under the header when the list shows no card, as translation keys (null when there are cards to show):
//   - no requests at all (total 0): "No requests yet" / "You haven't submitted any requests yet."
//   - requests exist, but the search, the filters or a status chip leave none: "No requests match your filters" / "Try changing or resetting the filters."
// `total` is the number of requests loaded (all of them); `shown` is how many the search, the filters and the chip leave.
export function emptyMessageOf(total, shown) {
  if (total === 0) return { titleKey: 'mr_none_title', subKey: 'mr_none_sub' };
  if (shown === 0) return { titleKey: 'mr_empty_title', subKey: 'mr_empty_sub' };
  return null;
}
