export interface TerminalRingChunk {
  seq: number;
  data: string;
  bytes: number;
  ts: number;
}

/**
 * O(1) cursor-based queue bounded by total UTF-8 byte budget.
 * Avoids Array.prototype.shift() O(n) memmoves under high terminal output rates.
 */
export class TerminalRingBuffer {
  private items: TerminalRingChunk[] = [];
  private head = 0;
  private totalBytesCount = 0;
  private readonly maxBytes: number;

  constructor(maxBytes = 256 * 1024) {
    this.maxBytes = Math.max(1024, maxBytes);
  }

  get length(): number {
    return this.items.length - this.head;
  }

  get totalBytes(): number {
    return this.totalBytesCount;
  }

  push(chunk: TerminalRingChunk): void {
    this.items.push(chunk);
    this.totalBytesCount += chunk.bytes;

    while (this.totalBytesCount > this.maxBytes && this.length > 1) {
      const removed = this.items[this.head];
      this.items[this.head] = undefined as unknown as TerminalRingChunk;
      this.head += 1;
      if (removed) {
        this.totalBytesCount -= removed.bytes;
      }
    }

    // Compact occasionally to release references without shifting on every push
    if (this.head >= 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  toArray(): TerminalRingChunk[] {
    return this.head === 0 ? this.items.slice() : this.items.slice(this.head);
  }

  readSince(sinceSeq = 0): TerminalRingChunk[] {
    const out: TerminalRingChunk[] = [];
    for (let i = this.head; i < this.items.length; i++) {
      const chunk = this.items[i];
      if (chunk.seq > sinceSeq) {
        out.push(chunk);
      }
    }
    return out;
  }

  clear(): void {
    this.items = [];
    this.head = 0;
    this.totalBytesCount = 0;
  }
}
