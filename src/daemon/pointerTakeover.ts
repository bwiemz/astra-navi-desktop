/**
 * His takeover of the mouse and keyboard ("leave my mouse alone"), held in her daemon, where her
 * tools run, until "resume hands". While it is held, only her tools that work his mouse, keyboard
 * or windows stop: her watching, missions and other work go on. It is kept in memory only.
 */
export class PointerTakeover {
  private held = false;
  private readonly isLocked: () => boolean;

  /** `isLocked`: whether the PC or her store is locked, from behind which it is not ended. */
  constructor(isLocked: () => boolean) {
    this.isLocked = isLocked;
  }

  /** True while her tools that work his mouse, keyboard or windows are held back for him. */
  get takenOver(): boolean {
    return this.held;
  }

  /**
   * His takeover (true) or its end (false, "resume hands"). As "resume hands", it is not ended
   * from behind the lock screen: `ok` is then false and it stays held.
   */
  set(active: boolean): { ok: boolean; takenOver: boolean } {
    if (!active && this.isLocked()) return { ok: false, takenOver: this.held };
    this.held = active;
    return { ok: true, takenOver: this.held };
  }

  /** Her hands given back by switching hands-off off, from the desktop or the phone, end it too. */
  release(): void {
    this.held = false;
  }
}
