// Grok is built but not in use yet. Rather than deleting the integration (engine, status
// store, provider plumbing and existing Grok-tagged data all still work), every place that
// lets someone CHOOSE Grok or shows its connection state is hidden behind this flag, so
// turning it back on is a one-line change.
//
// Deliberately not hidden: provider labels on historical rows (Results cards, Logs entries).
// Those describe data that already exists and would read as wrong if the label vanished.
export const GROK_ENABLED = false;
