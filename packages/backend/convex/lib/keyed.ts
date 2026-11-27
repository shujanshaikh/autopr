import { Equal, Hash } from "effect";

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
