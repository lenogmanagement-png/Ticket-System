export class CapaError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function disabledCapaAdapter() {
  const unavailable = async () => { throw new CapaError(503, 'CAPA_NOT_CONNECTED', 'LENOG CAPA is awaiting Production activation.'); };
  return { list: unavailable, detail: unavailable, dashboard: unavailable };
}
