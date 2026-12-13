/**
 * Stand-in for the Worker Loader binding on Node, where there is no workerd.
 * It records what the host asked to load and answers `run()` with whatever
 * the test provides. Real isolate behavior is covered in test/runtime.
 */
export class FakeLoader {
  loaded: WorkerLoaderWorkerCode[] = [];

  constructor(private readonly run: (code: WorkerLoaderWorkerCode) => Promise<unknown>) {}

  load(code: WorkerLoaderWorkerCode) {
    this.loaded.push(code);
    return { getEntrypoint: () => ({ run: () => this.run(code) }) };
  }

  get(): never {
    throw new Error("FakeLoader.get is not used by the runtime");
  }

  asBinding(): WorkerLoader {
    return this as unknown as WorkerLoader;
  }
}
