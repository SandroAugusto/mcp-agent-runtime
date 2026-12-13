/**
 * Stand-in for the Worker Loader binding. It records what the host asked to
 * load and answers `run()` with whatever the test provides, which makes host
 * logic easy to pin down. Real isolate behavior is covered by the contract tests.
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
