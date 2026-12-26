import { spawn, spawnSync } from 'node:child_process';

export interface IsolatedTransformParams {
  userCode: string;
  inputs: Record<string, unknown>;
  stepOutputs: Record<string, unknown>;
  paramsData: unknown;
  stepId: string;
  timeoutMs?: number;
}

const MAX_USER_CODE_BYTES = 64 * 1024;
const MAX_PAYLOAD_JSON_BYTES = 5 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_STDOUT_BYTES = MAX_OUTPUT_BYTES + 16 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_OLD_GEN_MB = 64;
const RESULT_SENTINEL = '__ECHOFORM_SANDBOX_RESULT__:';

const PERMISSION_FLAG_CANDIDATES = ['--permission', '--experimental-permission'] as const;

let cachedPermissionFlag: string | null = null;

/**
 * Detects once and caches whether this Node.js runtime accepts `--permission`
 * (Node 22.13+/23+) or `--experimental-permission` (Node 20-22.12).
 * Fails closed if neither flag is supported so untrusted code never runs without OS-level isolation.
 */
export function getSandboxPermissionFlag(): string {
  if (cachedPermissionFlag) {
    return cachedPermissionFlag;
  }

  for (const flag of PERMISSION_FLAG_CANDIDATES) {
    const probe = spawnSync(process.execPath, [flag, '-e', 'process.exit(0)'], {
      env: {},
      stdio: 'ignore',
      timeout: 3_000,
      windowsHide: true,
    });
    if (probe.status === 0 && !probe.error) {
      cachedPermissionFlag = flag;
      return flag;
    }
  }

  throw new Error(
    'Node.js permission model (--permission / --experimental-permission) is unavailable; refusing to run untrusted code.transform without sandbox isolation.'
  );
}

const RUNNER_BOOTSTRAP = `
'use strict';
const vm = require('node:vm');
const MAX_STDIN_BYTES = ${MAX_PAYLOAD_JSON_BYTES + MAX_USER_CODE_BYTES + 65_536};
const MAX_OUTPUT_BYTES = ${MAX_OUTPUT_BYTES};
const SENTINEL = ${JSON.stringify(RESULT_SENTINEL)};

function emit(payload) {
  process.stdout.write(SENTINEL + JSON.stringify(payload) + '\\n');
}

const chunks = [];
let totalBytes = 0;

process.stdin.on('data', (chunk) => {
  totalBytes += chunk.length;
  if (totalBytes > MAX_STDIN_BYTES) {
    emit({ ok: false, error: 'Transform sandbox input payload exceeded limit.' });
    process.exit(1);
    return;
  }
  chunks.push(chunk);
});

process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const frozenGlobal = Object.freeze(Object.create(null));
    const vmContext = vm.createContext(frozenGlobal, {
      codeGeneration: { strings: false, wasm: false },
    });

    const wrappedSource = [
      '"use strict";',
      '(function() {',
      '  const __safeStringify = JSON.stringify;',
      '  const input = JSON.parse(' + JSON.stringify(payload.inputJson) + ');',
      '  const context = JSON.parse(' + JSON.stringify(payload.contextJson) + ');',
      '  const params = JSON.parse(' + JSON.stringify(payload.paramsJson) + ');',
      '  const __transformResult = (function(input, context, params) {',
      payload.userCode,
      '  })(input, context, params);',
      '  return __safeStringify(__transformResult === undefined ? null : __transformResult);',
      '})();',
    ].join('\\n');

    const script = new vm.Script(wrappedSource, {
      filename: 'echoform-sandbox-' + String(payload.stepId || 'step') + '.js',
    });
    const serialized = script.runInContext(vmContext, {
      timeout: payload.vmTimeoutMs,
    });
    const out = typeof serialized === 'string' ? serialized : 'null';
    if (Buffer.byteLength(out, 'utf8') > MAX_OUTPUT_BYTES) {
      emit({
        ok: false,
        error: 'Transform sandbox output exceeded maximum allowed size (' + MAX_OUTPUT_BYTES + ' bytes).',
      });
      return;
    }
    emit({ ok: true, serialized: out });
  } catch (err) {
    emit({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
`;

/**
 * Runs untrusted `code.transform` JavaScript inside an isolated child Node process
 * launched with the Node Permission Model (`--permission` / `--experimental-permission`)
 * and ZERO `--allow-*` flags (blocking `fs`, `child_process`, and `worker_threads` with
 * `ERR_ACCESS_DENIED`), zero shared memory with the parent process, empty `env: {}`,
 * a 64 MB V8 heap cap (`--max-old-space-size=64`), strict timeout + `SIGKILL`,
 * bounded stdin/stdout JSON IPC, and an inner frozen zero-global `node:vm` context.
 */
export function runIsolatedTransform(params: IsolatedTransformParams): Promise<unknown> {
  if (
    typeof params.userCode !== 'string' ||
    Buffer.byteLength(params.userCode, 'utf8') > MAX_USER_CODE_BYTES
  ) {
    return Promise.reject(
      new Error(`Transform code exceeds maximum allowed size (${MAX_USER_CODE_BYTES} bytes).`)
    );
  }

  let permFlag: string;
  try {
    permFlag = getSandboxPermissionFlag();
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }

  const vmTimeoutMs = Math.max(100, Math.min(5_000, params.timeoutMs ?? 500));
  const watchdogMs = Math.max(1_200, vmTimeoutMs + 750);

  let inputJson: string;
  let contextJson: string;
  let paramsJson: string;
  try {
    inputJson = JSON.stringify(params.inputs ?? {});
    contextJson = JSON.stringify(params.stepOutputs ?? {});
    paramsJson = JSON.stringify(params.paramsData ?? {});
    const totalPayloadBytes =
      Buffer.byteLength(inputJson, 'utf8') +
      Buffer.byteLength(contextJson, 'utf8') +
      Buffer.byteLength(paramsJson, 'utf8');
    if (totalPayloadBytes > MAX_PAYLOAD_JSON_BYTES) {
      return Promise.reject(
        new Error(`Transform inputs exceed maximum allowed size (${MAX_PAYLOAD_JSON_BYTES} bytes).`)
      );
    }
  } catch (err) {
    return Promise.reject(
      new Error(
        `Failed to serialize transform inputs: ${err instanceof Error ? err.message : String(err)}`
      )
    );
  }

  const ipcPayload = JSON.stringify({
    userCode: params.userCode,
    inputJson,
    contextJson,
    paramsJson,
    stepId: params.stepId.replace(/[^a-zA-Z0-9_-]/g, ''),
    vmTimeoutMs,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(
      process.execPath,
      [permFlag, `--max-old-space-size=${MAX_OLD_GEN_MB}`, '-e', RUNNER_BOOTSTRAP],
      {
        env: {},
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const killChild = () => {
      try {
        if (!child.killed) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore kill errors if process already exited
      }
    };

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild();
      cb();
    };

    const timer = setTimeout(() => {
      finish(() => {
        reject(new Error(`Transform sandbox timed out after ${watchdogMs}ms.`));
      });
    }, watchdogMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        finish(() => {
          reject(
            new Error(
              `Transform sandbox output exceeded maximum allowed size (${MAX_OUTPUT_BYTES} bytes).`
            )
          );
        });
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_STDERR_BYTES) {
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        stderrBytes += Math.min(chunk.length, remaining);
      }
    });

    child.on('error', (err: Error) => {
      finish(() => {
        reject(new Error(`Transform sandbox process error: ${err.message}`));
      });
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      finish(() => {
        const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
        const stderrText = Buffer.concat(stderrChunks).toString('utf8');

        const sentinelLine = stdoutText
          .split(/\r?\n/)
          .find((line) => line.startsWith(RESULT_SENTINEL));

        if (sentinelLine) {
          try {
            const msg = JSON.parse(sentinelLine.slice(RESULT_SENTINEL.length)) as {
              ok?: boolean;
              serialized?: string;
              error?: string;
            };
            if (!msg || !msg.ok) {
              reject(new Error(msg?.error ?? 'Transform sandbox execution failed.'));
              return;
            }
            resolve(typeof msg.serialized === 'string' ? JSON.parse(msg.serialized) : null);
            return;
          } catch (err) {
            reject(
              new Error(
                `Invalid JSON returned from transform sandbox: ${
                  err instanceof Error ? err.message : String(err)
                }`
              )
            );
            return;
          }
        }

        const isOom =
          signal === 'SIGABRT' ||
          code === 134 ||
          /out of memory|heap limit|Allocation failed/i.test(stderrText);

        if (isOom) {
          reject(
            new Error(
              `Transform sandbox exceeded ${MAX_OLD_GEN_MB}MB heap memory limit and was terminated safely.`
            )
          );
          return;
        }

        if (code !== 0 || signal) {
          reject(
            new Error(
              `Transform sandbox exited abnormally (code ${code ?? 'null'}, signal ${signal ?? 'none'}).`
            )
          );
          return;
        }

        resolve(null);
      });
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if child process exits before consuming stdin
    });
    child.stdin.end(ipcPayload, 'utf8');
  });
}
