// SQL expressions are fixed by each caller. Only values come from user filters.
export function where(expressions: Record<string, string | undefined>) {
  const clauses: string[] = [];
  const values: string[] = [];
  for (const [expression, value] of Object.entries(expressions)) {
    if (value === undefined) continue;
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
