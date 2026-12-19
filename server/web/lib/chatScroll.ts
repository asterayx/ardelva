// The user's upward scroll wins over streaming layout updates, even near the bottom.
export class ChatScroll {
  following = true;
  private top = 0;

  pause() { this.following = false; }
  follow() { this.following = true; }
  record(top: number) { this.top = top; }

  // A layout commit may happen before the browser delivers the scroll event.
  beforeLayout(top: number, distance: number) {
    if (top < this.top - 0.5 && distance > 2) this.pause();
  }

  observe(top: number, distance: number) {
    this.beforeLayout(top, distance);
    // Only movement toward the actual bottom re-enables following. A delayed
    // event from our own scrollTop assignment must not undo a user's pause.
    if (top > this.top + 0.5 && distance <= 2) this.follow();
    this.record(top);
  }
}
