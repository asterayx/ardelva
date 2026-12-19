// Follow the newest message only while the reader has not deliberately moved away.
export class ChatFollow {
  following = true;
  private top = 0;

  pause() { this.following = false; }
  wrote(top: number) { this.top = top; }
  jump(top: number) { this.following = true; this.wrote(top); }

  observe(top: number, distance: number) {
    // Programmatic writes are recorded before their asynchronous scroll events.
    // A small upward movement must detach, even within the old 80px threshold.
    if (top < this.top - 0.5 && distance > 2) this.pause();
    else if (top > this.top + 0.5 && distance <= 2) this.following = true;
    this.wrote(top);
  }
}

// Only a fresh, authoritative terminal snapshot can repair a missing run event.
// Never clear a different run that started while the request was in flight.
export function canApplySettledRun<T>(initial: T | null | undefined, current: T | null | undefined, remote: T | null, sameAccount: boolean) {
  return initial != null && initial === current && remote === null && sameAccount;
}
