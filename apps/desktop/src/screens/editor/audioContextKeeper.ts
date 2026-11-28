/**
 * Keeps the editor preview's AudioContext playable.
 *
 * WebKit (the macOS Tauri webview) starts a context only from a user gesture, and after an
 * output device change or sleep it can leave the context "interrupted" (a non-standard
 * state) or suspended for good. resume() outside a gesture then does nothing, so the
 * preview went silent until the editor was reopened. Here a context that cannot run for a
 * moment is marked stale, and the next click or key press replaces it with a fresh one,
 * which starts at once because it is created inside the gesture.
 */
const STUCK_MS = 1000;

export class AudioContextKeeper {
  ctx: AudioContext | null = null;
  private notRunningSince: number | null = null;
  private stale = false;

  constructor(private readonly onCreate: (ctx: AudioContext) => void) {}

  /** Call from a user gesture: creates, replaces or resumes the context. */
  unlock(): void {
    const ctx = this.ctx;
    const state = ctx?.state as string | undefined;
    if (!ctx || state === "closed" || state === "interrupted" || this.stale) this.create();
    if (this.ctx!.state !== "running") void this.ctx!.resume().catch(() => undefined);
  }

  /** Every frame while the preview should be heard: whether the context can play right now. */
  ready(): boolean {
    const ctx = this.ctx;
    if (!ctx) return false;
    if (ctx.state === "running") {
      this.notRunningSince = null;
      return true;
    }
    void ctx.resume().catch(() => undefined);
    const now = performance.now();
    this.notRunningSince ??= now;
    if (now - this.notRunningSince > STUCK_MS) this.stale = true;
    return false;
  }

  /** The clock froze while running (device change): start over now; a gesture finishes the job if needed. */
  rebuild(): void {
    this.create();
    void this.ctx!.resume().catch(() => undefined);
  }

  close(): void {
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  private create(): void {
    this.close();
    this.ctx = new AudioContext();
    this.stale = false;
    this.notRunningSince = null;
    this.onCreate(this.ctx);
  }
}
