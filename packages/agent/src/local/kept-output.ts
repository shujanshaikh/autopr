export class KeptOutput {
  private readonly head: Buffer[] = [];
  private tail: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private total = 0;
  private readonly headLimit: number;
  private readonly tailLimit: number;

  constructor(private readonly limit: number) {
    this.headLimit = Math.ceil(limit / 2);
    this.tailLimit = limit - this.headLimit;
  }

  add(chunk: Buffer) {
    this.total += chunk.length;
    const taken = Math.min(chunk.length, this.headLimit - this.headBytes);
    if (taken > 0) {
      this.head.push(chunk.subarray(0, taken));
      this.headBytes += taken;
    }
    if (taken === chunk.length) return;
    this.tail.push(chunk.subarray(taken));
    this.tailBytes += chunk.length - taken;
    if (this.tailBytes > 2 * this.tailLimit + 65_536) this.trim();
  }

  get truncated() {
    return this.total > this.limit;
  }

  private trim() {
    const kept = Buffer.concat(this.tail, this.tailBytes).subarray(-this.tailLimit);
    this.tail = [Buffer.from(kept)];
    this.tailBytes = kept.length;
  }

  text() {
    const head = Buffer.concat(this.head, this.headBytes);
    if (!this.truncated) return Buffer.concat([head, ...this.tail]).toString("utf8");
    this.trim();
    const tail = this.tail[0] ?? Buffer.alloc(0);
    let start = 0;
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start += 1;
    const before = new TextDecoder().decode(head, { stream: true });
    const after = tail.subarray(start).toString("utf8");
    return `${before}\n[${this.total - Buffer.byteLength(before) - Buffer.byteLength(after)} bytes cut]\n${after}`;
  }
}
