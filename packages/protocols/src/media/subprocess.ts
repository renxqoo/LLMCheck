export interface CappedSubprocessOptions {
  readonly stdin?: Uint8Array;
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes?: number;
  readonly captureStderr?: boolean;
}

export interface CappedSubprocessResult {
  readonly stdout: Uint8Array<ArrayBuffer>;
  readonly stderr: Uint8Array<ArrayBuffer>;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onExceed?: () => void,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        truncated = true;
        onExceed?.();
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        onExceed?.();
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, truncated };
}

/**
 * Spawns a local media tool subprocess (e.g. ffmpeg / ffprobe) with unified
 * timeout enforcement, stdin byte delivery, and bounded stdout/stderr caps to
 * prevent decompression bombs or pipe deadlocks.
 */
export async function runCappedSubprocess(
  cmd: string[],
  options: CappedSubprocessOptions,
): Promise<CappedSubprocessResult> {
  const captureStderr = options.captureStderr ?? false;
  const maxStderrBytes = options.maxStderrBytes ?? 64 * 1024;
  let timedOut = false;

  const proc = Bun.spawn(cmd, {
    stdin: options.stdin,
    stdout: "pipe",
    stderr: captureStderr ? "pipe" : "ignore",
  });

  const killProc = () => {
    try {
      proc.kill(9);
    } catch {
      // ignore race with exit
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
  }, options.timeoutMs);

  try {
    const stdoutPromise = readStreamCapped(
      proc.stdout as ReadableStream<Uint8Array>,
      options.maxStdoutBytes,
      killProc,
    );
    const stderrPromise = captureStderr
      ? readStreamCapped(
          proc.stderr as ReadableStream<Uint8Array>,
          maxStderrBytes,
        )
      : Promise.resolve({
          bytes: new Uint8Array(0),
          truncated: false,
        });

    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      stdoutPromise,
      stderrPromise,
      proc.exited,
    ]);

    return {
      stdout: stdoutRes.bytes,
      stderr: stderrRes.bytes,
      exitCode,
      timedOut,
      stdoutTruncated: stdoutRes.truncated,
      stderrTruncated: stderrRes.truncated,
    };
  } finally {
    clearTimeout(timer);
  }
}
