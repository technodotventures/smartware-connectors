// SQL expressions are fixed by each caller. Only values come from user filters.
export function where(expressions: Record<string, string | undefined>) {
  const clauses: string[] = [];
  const values: string[] = [];
  for (const [expression, value] of Object.entries(expressions)) {
    if (value === undefined) continue;
    if (!value.isWellFormed()) throw new TypeError('Invalid Unicode in query filter');
    clauses.push(expression);
    values.push(value);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values };
}

export function validateExpiry(value?: number | null): number | null {
  if (value == null) return null;
  if (!Number.isSafeInteger(value)) throw new RangeError('Expected expiry in epoch milliseconds');
  return value;
}

// Lone surrogates become U+FFFD at the SQLite boundary and can alias another identity.
export function validGrantField(value: string): boolean {
  return typeof value === 'string' && value.isWellFormed() && value.trim().length > 0;
}

export function validateGrantTarget(actor: string, service: string, pattern = '*'): void {
  if (![actor, service, pattern].every(validGrantField)) {
    throw new TypeError('Grant actor, service and tool pattern must be nonempty, well-formed strings');
  }
}

export function inserted<T>(row: unknown): T {
  if (!row) throw new Error('SQLite did not insert the requested row');
  return row as T;
}
