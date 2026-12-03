/** Use only the paired profile's normal windows. Never adopt or remove a user tab. */
export async function openCollectorTab(api, url) {
  const windows = (await api.windows.getAll({ windowTypes: ['normal'] }))
    .filter(window => Number.isInteger(window.id) && !window.incognito);
  const existing = windows.find(window => window.focused) ?? windows[0];
  if (existing) return api.tabs.create({ windowId: existing.id, url, active: true });

  // A background Chrome profile has no current window for tabs.create().
  const created = await api.windows.create({ url, type: 'normal', focused: true, incognito: false });
  if (!Number.isInteger(created?.id)) throw new Error('Collector window creation was not acknowledged');
  const tabs = created.tabs ?? await api.tabs.query({ windowId: created.id });
  const tab = tabs.find(item => Number.isInteger(item.id) && (item.url === url || item.pendingUrl === url));
  if (!tab) throw new Error('Collector initial tab identity unavailable');
  return tab;
}
