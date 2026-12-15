export class Owner {
  private live = new Set<() => void>();
  private done = false;
  private controller = new AbortController();

  constructor(readonly pluginId: string) {}

  get ended(): boolean {
    return this.done;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get size(): number {
    return this.live.size;
  }

  track(dispose: () => void): () => void {
    if (this.done) {
      safely(this.pluginId, dispose, "late disposer failed");
      return () => {};
    }
    const entry = () => dispose();
    this.live.add(entry);
    return () => void this.live.delete(entry);
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    this.controller.abort();
    const disposers = [...this.live].reverse();
    this.live.clear();
    for (const dispose of disposers) safely(this.pluginId, dispose, "disposer failed during unload");
  }
}

function safely(pluginId: string, fn: () => void, what: string) {
  try {
    fn();
  } catch (error) {
    console.error(`[plugins] ${pluginId}: ${what}`, error);
  }
}

export function ownedDisposer(owner: Owner | null, cleanup: () => void): () => void {
  let live = true;
  const run = () => {
    if (!live) return;
    live = false;
    cleanup();
  };
  if (!owner) return run;
  const release = owner.track(run);
  return () => {
    release();
    run();
  };
}

let current: Owner | null = null;

export function runAs<T>(owner: Owner | null, fn: () => T): T {
  const previous = current;
  current = owner;
  try {
    return fn();
  } finally {
    current = previous;
  }
}

export function currentOwner(): Owner | null {
  return current;
}

export function bindOwner<A extends unknown[], R>(owner: Owner | null, fn: (...args: A) => R): (...args: A) => R {
  if (!owner) return fn;
  return (...args: A) => runAs(owner, () => fn(...args));
}

export function resetLifetimeForTests(): void {
  current = null;
}
