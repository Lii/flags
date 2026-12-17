// Bucketing. A user's place in a rollout comes from hashing the flag's key,
// its salt and the user's key, so it is the same on every server and every
// SDK, needs no storage, and does not change between requests.

const encoder = new TextEncoder();

/** MurmurHash3, x86 32-bit variant, over the UTF-8 bytes of `key`. */
export function murmur3(key: string, seed = 0): number {
  const data = encoder.encode(key);
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let h = seed >>> 0;
  const blocks = data.length & ~3;

  for (let i = 0; i < blocks; i += 4) {
    let k = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }

  let k = 0;
  const tail = data.length & 3;
  if (tail === 3) k ^= data[blocks + 2] << 16;
  if (tail >= 2) k ^= data[blocks + 1] << 8;
  if (tail >= 1) {
    k ^= data[blocks];
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
  }

  h ^= data.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Rollout weights are in thousandths of a percent, so they add up to this. */
export const BUCKETS = 100_000;

/** A number in [0, BUCKETS) for this flag and user. */
export function bucket(flagKey: string, salt: string, value: string): number {
  return murmur3(`${flagKey}.${salt}.${value}`) % BUCKETS;
}

/**
 * Picks a variation by walking the cumulative weights. Raising one variation's
 * weight only moves users into it from later variations: everyone who already
 * had it keeps it, which is what makes a gradual rollout safe to widen.
 */
export function pick(weights: readonly number[], b: number): number {
  let total = 0;
  for (let i = 0; i < weights.length; i++) {
    total += weights[i];
    if (b < total) return i;
  }
  return weights.length - 1;
}
