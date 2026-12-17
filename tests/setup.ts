// jsdom has no layout engine. Fixtures describe geometry with
// data-rect="top,left,width,height"; anything else measures as empty.
Element.prototype.getBoundingClientRect = function getBoundingClientRect(this: Element): DOMRect {
  const [top = 0, left = 0, width = 0, height = 0] = (this.getAttribute('data-rect') ?? '')
    .split(',')
    .filter(Boolean)
    .map(Number);
  return {
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
};

if (!globalThis.CSS?.escape) {
  (globalThis as unknown as { CSS: { escape: (value: string) => string } }).CSS = {
    escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
  };
}
