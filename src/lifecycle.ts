export interface ApiRuntime {
  stop: () => Promise<void>;
}

export interface WorkerRuntime {
  ready: Promise<void>;
  stop: () => Promise<void>;
}

export interface ApplicationRuntime {
  shutdown: () => Promise<void>;
}

export interface ApplicationDependencies {
  startApi?: () => Promise<ApiRuntime>;
  startWorker?: () => WorkerRuntime;
  closeDispatchQueue: () => Promise<void>;
  closeRedis: () => Promise<void>;
  disconnectPrisma: () => Promise<void>;
}

export interface LifecycleOptions {
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  forceExit?: (code: number) => void;
}

export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 25_000;

export const withTimeout = async <T>(
  operation: Promise<T>,
  timeoutMs: number,
  operationName: string,
  onTimeout: () => void = () => undefined,
): Promise<T> => {
  if (timeoutMs <= 0) throw new RangeError("timeoutMs must be positive");

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout();
      } catch (error) {
        reject(error);
        return;
      }
      reject(new Error(`${operationName} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export const startApplication = async (
  dependencies: ApplicationDependencies,
  options: LifecycleOptions = {},
): Promise<ApplicationRuntime> => {
  if (!dependencies.startApi && !dependencies.startWorker) {
    throw new Error("At least one application component must be started");
  }

  const startupTimeoutMs =
    options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const forceExit = options.forceExit ?? ((code: number) => process.exit(code));

  let api: ApiRuntime | undefined;
  let worker: WorkerRuntime | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      const apiToStop = api;
      const workerToStop = worker;
      const stopTasks: Promise<void>[] = [];
      if (apiToStop) {
        stopTasks.push(Promise.resolve().then(() => apiToStop.stop()));
      }
      if (workerToStop) {
        stopTasks.push(Promise.resolve().then(() => workerToStop.stop()));
      }
      const stopResults = await Promise.allSettled(stopTasks);
      const failures = stopResults.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );

      for (const closeDependency of [
        dependencies.closeDispatchQueue,
        dependencies.closeRedis,
        dependencies.disconnectPrisma,
      ]) {
        try {
          await closeDependency();
        } catch (error) {
          failures.push(error);
        }
      }

      if (failures.length > 0) {
        throw new AggregateError(failures, "Application shutdown failed");
      }
    })();

    return shutdownPromise;
  };

  try {
    if (dependencies.startApi) {
      api = await dependencies.startApi();
    }
    if (dependencies.startWorker) {
      worker = dependencies.startWorker();
      await withTimeout(
        worker.ready,
        startupTimeoutMs,
        "Dispatch worker startup",
      );
    }
  } catch (startupError) {
    try {
      await withTimeout(
        shutdown(),
        shutdownTimeoutMs,
        "Startup cleanup",
        () => {
          console.error("Startup cleanup timed out; forcing process exit");
          forceExit(1);
        },
      );
    } catch (cleanupError) {
      throw new AggregateError(
        [startupError, cleanupError],
        "Application startup failed and cleanup was incomplete",
      );
    }
    throw startupError;
  }

  return { shutdown };
};

export const runApplicationProcess = (
  name: string,
  start: () => Promise<ApplicationRuntime>,
): void => {
  let startupPromise: Promise<ApplicationRuntime>;
  let runtime: ApplicationRuntime | undefined;
  let startupFailed = false;
  let shutdownRequested = false;
  let shutdownPromise: Promise<void> | undefined;

  const shutdown = async (): Promise<void> => {
    shutdownRequested = true;
    try {
      const activeRuntime = runtime ?? (await startupPromise);
      runtime = activeRuntime;
      await activeRuntime.shutdown();
    } catch (error) {
      if (!startupFailed) throw error;
    }
  };

  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shutdownPromise) return;
    console.info(`${signal} received; shutting down ${name}`);
    shutdownPromise = withTimeout(
      shutdown(),
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
      `${name} shutdown`,
      () => {
        console.error(`${name} shutdown timed out; forcing process exit`);
        process.exit(1);
      },
    ).catch((error: unknown) => {
      console.error(`${name} shutdown failed:`, error);
      process.exitCode = 1;
    });
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  startupPromise = start();
  void startupPromise.then(
    (startedRuntime) => {
      runtime = startedRuntime;
      console.info(`${name} started`);
      if (shutdownRequested) {
        void startedRuntime.shutdown().catch((error: unknown) => {
          console.error(`${name} shutdown failed:`, error);
          process.exitCode = 1;
        });
      }
    },
    (error: unknown) => {
      startupFailed = true;
      console.error(`${name} startup failed:`, error);
      process.exitCode = 1;
    },
  );
};
