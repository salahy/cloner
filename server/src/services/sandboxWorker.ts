import { Worker } from 'node:worker_threads';

export interface IsolatedTransformParams {
  userCode: string;
  inputs: Record<string, unknown>;
  stepOutputs: Record<string, unknown>;
  paramsData: unknown;
  stepId: string;
  timeoutMs?: number;
}

const WORKER_SCRIPT = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

try {
  const vmContext = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  const wrappedSource = [
    '"use strict";',
    'const input = JSON.parse(' + JSON.stringify(workerData.inputJson) + ');',
    'const context = JSON.parse(' + JSON.stringify(workerData.contextJson) + ');',
    'const params = JSON.parse(' + JSON.stringify(workerData.paramsJson) + ');',
    'const __transformResult = (function() {',
    workerData.userCode,
    '})();',
    'JSON.stringify(__transformResult === undefined ? null : __transformResult);',
  ].join('\\n');

  const script = new vm.Script(wrappedSource, {
    filename: 'echoform-sandbox-' + workerData.stepId + '.js',
  });
  const serialized = script.runInContext(vmContext, {
    timeout: workerData.vmTimeoutMs,
  });
  parentPort.postMessage({
    ok: true,
    serialized: typeof serialized === 'string' ? serialized : 'null',
  });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  });
}
`;

const MAX_OLD_GEN_MB = 64;
const MAX_YOUNG_GEN_MB = 16;
const CODE_RANGE_MB = 16;

/**
 * Runs untrusted code.transform JavaScript inside a short-lived Node Worker thread
 * with strict V8 heap caps (64 MB old gen) plus an inner zero-global node:vm context.
 * Memory bombs and infinite loops terminate the isolated worker without affecting
 * the Echoform control plane process.
 */
export function runIsolatedTransform(params: IsolatedTransformParams): Promise<unknown> {
  const vmTimeoutMs = Math.max(100, Math.min(5_000, params.timeoutMs ?? 500));
  const watchdogMs = Math.max(750, vmTimeoutMs + 250);

  let inputJson: string;
  let contextJson: string;
  let paramsJson: string;
  try {
    inputJson = JSON.stringify(params.inputs ?? {});
    contextJson = JSON.stringify(params.stepOutputs ?? {});
    paramsJson = JSON.stringify(params.paramsData ?? {});
  } catch (err) {
    return Promise.reject(
      new Error(
        `Failed to serialize transform inputs: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      workerData: {
        userCode: params.userCode,
        inputJson,
        contextJson,
        paramsJson,
        stepId: params.stepId.replace(/[^a-zA-Z0-9_-]/g, ''),
        vmTimeoutMs,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: MAX_OLD_GEN_MB,
        maxYoungGenerationSizeMb: MAX_YOUNG_GEN_MB,
        codeRangeSizeMb: CODE_RANGE_MB,
      },
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(new Error(`Transform sandbox timed out after ${watchdogMs}ms.`));
    }, watchdogMs);
    timer.unref();

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      cb();
    };

    worker.on('message', (msg: { ok?: boolean; serialized?: string; error?: string }) => {
      finish(() => {
        if (!msg || !msg.ok) {
          reject(new Error(msg?.error ?? 'Transform sandbox execution failed.'));
          return;
        }
        try {
          resolve(typeof msg.serialized === 'string' ? JSON.parse(msg.serialized) : null);
        } catch (err) {
          reject(
            new Error(
              `Invalid JSON returned from transform sandbox: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          );
        }
      });
    });

    worker.on('error', (err: Error & { code?: string }) => {
      finish(() => {
        const isOom =
          err.code === 'ERR_WORKER_OUT_OF_MEMORY' ||
          /out of memory|heap limit/i.test(err.message);
        reject(
          new Error(
            isOom
              ? `Transform sandbox exceeded ${MAX_OLD_GEN_MB}MB heap memory limit and was terminated safely.`
              : `Transform sandbox error: ${err.message}`
          )
        );
      });
    });

    worker.on('exit', (code) => {
      if (settled) return;
      finish(() => {
        if (code !== 0) {
          reject(new Error(`Transform sandbox exited abnormally (code ${code}).`));
        } else {
          resolve(null);
        }
      });
    });
  });
}
