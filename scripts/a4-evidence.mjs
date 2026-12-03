/** Durable application upload success, distinct from optional publication. */
export function uploadReceipts(android) {
  if (!Array.isArray(android.submissions)) throw new Error('Missing submission receipt coverage');
  return android.submissions;
}
