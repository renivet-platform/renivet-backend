/** Exact INR values for W3 candidate contracts. No provider calls or persistence. */
const MAX = 9223372036854775807n;

function bounded(value: bigint): bigint {
  if (value < 0n || value > MAX) throw new RangeError('INR minor units outside BIGINT range');
  return value;
}

export function parsePaise(value: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 19) throw new TypeError('Expected canonical integer paise string');
  return bounded(BigInt(value));
}

export function rupeesToPaise(value: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$/.test(value) || value.length > 22) throw new TypeError('Expected non-negative rupees with at most two decimal places');
  const [whole, fraction = ''] = value.split('.');
  return bounded(BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0')));
}

export function paiseToRupees(value: bigint): string {
  const amount = bounded(value);
  return `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`;
}

export function sumPaise(values: bigint[]): bigint {
  return values.reduce((sum, value) => bounded(sum + bounded(value)), 0n);
}

/** Largest-remainder split: weights and IDs are supplied by an approved policy. */
export function allocatePaise(total: bigint, lines: { id: string; weight: bigint }[]): { id: string; amount: bigint }[] {
  bounded(total);
  if (!lines.length || new Set(lines.map(line => line.id)).size !== lines.length || lines.some(line => !line.id || line.weight < 0n)) throw new TypeError('Invalid allocation lines');
  const weight = lines.reduce((sum, line) => sum + line.weight, 0n);
  if (weight === 0n) throw new RangeError('Allocation weight must be positive');
  const shares = lines.map(line => ({ id: line.id, amount: total * line.weight / weight, remainder: total * line.weight % weight }));
  let remaining = total - shares.reduce((sum, share) => sum + share.amount, 0n);
  const ordered = [...shares].sort((a, b) => a.remainder === b.remainder ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.remainder > b.remainder ? -1 : 1);
  for (const share of ordered) { if (remaining === 0n) break; share.amount += 1n; remaining -= 1n; }
  return shares.map(({ id, amount }) => ({ id, amount: bounded(amount) }));
}

export function assertRefundWithinCapture(captured: bigint, refunded: bigint, requested: bigint): void {
  bounded(captured); bounded(refunded); bounded(requested);
  if (refunded > captured || requested > captured - refunded) throw new RangeError('Refund exceeds capture');
}

export function assertBalancedJournal(entries: { currency: string; debit: bigint; credit: bigint }[]): void {
  if (!entries.length || entries.some(entry => entry.currency !== 'INR')) throw new TypeError('Journal requires INR entries');
  const debits = sumPaise(entries.map(entry => entry.debit));
  const credits = sumPaise(entries.map(entry => entry.credit));
  if (debits !== credits) throw new RangeError('Unbalanced journal');
}
