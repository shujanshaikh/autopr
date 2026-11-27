import { Equal, Hash } from "effect";

export class Keyed<P> implements Equal.Equal {
  constructor(
    readonly key: string,
    readonly payload: P,
  ) {}

  static forKey<P>(key: string): Keyed<P> {
    return new Keyed<P>(key, undefined as never);
  }

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof Keyed && that.key === this.key;
  }

  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}
