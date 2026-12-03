export function downloadCsv(csv: string, localDate: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try { const link = document.createElement('a'); link.href = url; link.download = `sniper-${localDate}.csv`;
    document.body.append(link); link.click(); link.remove(); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
}

export function pendingActionId(kind: 'use' | 'undo', id: string): string {
  const key = `v2:${kind}:${id}`;
  const existing = sessionStorage.getItem(key);
  if (existing) return existing;
  const actionId = crypto.randomUUID();
  sessionStorage.setItem(key, actionId);
  return actionId;
}
export function clearPendingAction(kind: 'use' | 'undo', id: string): void { sessionStorage.removeItem(`v2:${kind}:${id}`); }
