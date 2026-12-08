/**
 * What a start made and must undo: each resource is listed as it is made, so a start that
 * throws part-way releases what it had made, and a stop releases everything, in reverse order.
 */
export class Disposables {
  private readonly releases: (() => void)[] = [];

  /** `resource`, listed with how it is released; undefined is listed as nothing. */
  own<T>(resource: T, release: (r: NonNullable<T>) => void): T {
    if (resource !== undefined && resource !== null) {
      this.releases.push(() => release(resource));
    }
    return resource;
  }

  /** Lists `release` to run with the rest. */
  defer(release: () => void): void {
    this.releases.push(release);
  }

  /**
   * Runs every release, last listed first, each once; one that throws is passed to `failed`
   * and the rest still run.
   */
  release(failed: (err: unknown) => void): void {
    for (let r = this.releases.pop(); r; r = this.releases.pop()) {
      try {
        r();
      } catch (err) {
        failed(err);
      }
    }
  }
}
