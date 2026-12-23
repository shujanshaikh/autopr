import type { UIMessageChunk } from "ai";

export class RunLog {
  private readonly chunks: UIMessageChunk[] = [];
  private readonly listeners = new Set<() => void>();
  private ended = false;

  constructor(readonly runId: string) {}

  add(chunk: UIMessageChunk) {
    this.chunks.push(chunk);
    this.wake();
  }

  end() {
    this.ended = true;
    this.wake();
  }

  read(from: number) {
    return { chunks: this.chunks.slice(from), ended: this.ended };
  }

  listen(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private wake() {
    for (const listener of this.listeners) listener();
  }
}
