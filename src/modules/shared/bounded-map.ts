/**
 * Map that keeps at most `limit` entries, dropping the least recently written
 * ones. Used for caches that would otherwise grow for as long as a tab stays
 * open while the user scrolls the timeline.
 */
export class BoundedMap<K, V> extends Map<K, V> {
  constructor(private readonly limit: number) {
    super();
  }

  override set(key: K, value: V): this {
    // Re-inserting moves the key to the end, so the oldest entry stays first.
    if (this.has(key)) this.delete(key);
    super.set(key, value);
    while (this.size > this.limit) {
      const oldest = this.keys().next().value as K;
      this.delete(oldest);
    }
    return this;
  }
}
