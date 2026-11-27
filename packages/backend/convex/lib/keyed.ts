import { Equal, Hash } from "effect";

/**
 * A `Cache` key compared by `key` alone, carrying what the lookup needs.
 * Concurrent lookups of one key share the first caller's payload.
 */
export class Keyed<P> implements Equal.Equal {
  constructor(
    readonly key: string,
    readonly payload: P,
  ) {}

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof Keyed && that.key === this.key;
  }

  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}
