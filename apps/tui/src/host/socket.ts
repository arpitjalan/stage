/**
 * The herdr transport: newline-delimited JSON over a unix socket. One request
 * per connection — connect, write one line, read one line, close.
 *
 * Every call here is a discrete user action (send a review, list the agents),
 * so there is no session to keep warm and therefore no reconnect or
 * multiplexing state to own — only the one request line's own backpressure
 * (see `flush`). Request ids are fixed rather than correlated:
 * a malformed or unknown method fails in herdr BEFORE the id is parsed and
 * comes back with `"id":""`, so matching ids would turn every protocol error
 * into a hang.
 */

/** Every leg but the write one (§ herdr.ts): a local unix round trip that has
 *  not answered in two seconds is not going to. */
export const DEFAULT_TIMEOUT_MS = 2000;

/** Namespaced so it can never collide with a code herdr itself sends. */
export const TIMEOUT_CODE = "stage:timeout";

/** A failed request. `code` is herdr's own error code (or TIMEOUT_CODE) —
 *  callers branch on it, never on the prose. */
export interface HostError extends Error {
  code?: string;
}

export function hostError(code: string, message: string): HostError {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** The error code of a thrown request failure, or null for anything else. */
export function errorCode(error: unknown): string | null {
  const code = (error as HostError | null)?.code;
  return typeof code === "string" ? code : null;
}

/** The first line of a failure, for a notice. herdr's `code: message` prose can
 *  run to several lines and must never be dumped raw into the footer. */
export function errorSummary(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0]?.trim() || "host request failed";
}

/** The `result` value of one request. Throws on a herdr error response, an
 *  unreachable socket, a closed connection, an unparseable line, or a timeout. */
export function request(
  socketPath: string,
  method: string,
  params: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let socket: { end(): void } | null = null;
    let settled = false;
    let buffer = "";
    // Streamed: a multi-byte character can straddle two data callbacks.
    const decoder = new TextDecoder();

    // The request line, and how much of it the kernel has taken. Bun does NOT
    // buffer past the socket's send space (~8KB on a macOS unix socket) — it
    // returns a short count and expects the rest on `drain`. A review of a few
    // dozen comments clears that easily, and a truncated line has no newline,
    // so the peer would simply never answer and the call would time out.
    let pending: Uint8Array | null = null;
    let sent = 0;
    const flush = (handle: {
      write(data: Uint8Array, byteOffset?: number, byteLength?: number): number;
    }) => {
      // A drain can still arrive after a timeout ended the socket; writing
      // into that would throw out of the callback.
      if (pending === null || settled) {
        return;
      }
      // byteLength is NOT optional once an offset is given: Bun range-checks it
      // against the whole buffer and throws when it overruns from `sent`.
      // A negative return is a write error; the socket's own error/close
      // callback settles us, so leaving `pending` in place is safe.
      const written = handle.write(pending, sent, pending.length - sent);
      if (written > 0) {
        sent += written;
      }
      if (sent >= pending.length) {
        pending = null;
      }
    };

    const finish = (error: HostError | null, value?: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket?.end();
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    const timer = setTimeout(
      () => finish(hostError(TIMEOUT_CODE, `${method} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );

    void Bun.connect({
      unix: socketPath,
      socket: {
        open(handle) {
          socket = handle;
          pending = new TextEncoder().encode(
            `${JSON.stringify({ id: "stage", method, params })}\n`,
          );
          sent = 0;
          flush(handle);
        },
        drain(handle) {
          socket = handle;
          flush(handle);
        },
        data(handle, chunk) {
          socket = handle;
          buffer += decoder.decode(chunk, { stream: true });
          const newline = buffer.indexOf("\n");
          if (newline < 0) {
            return;
          }
          try {
            finish(null, resultOf(buffer.slice(0, newline)));
          } catch (error) {
            finish(error as HostError);
          }
        },
        close() {
          finish(hostError("closed", `${method}: host closed the connection`));
        },
        error(_handle, error) {
          finish(hostError("socket", `${method}: ${error.message}`));
        },
      },
    }).catch((error: unknown) => {
      finish(hostError("unreachable", `${method}: ${errorSummary(error)}`));
    });
  });
}

/** Unwrap one response line. Throws (rather than returning) so the caller's
 *  single failure path covers protocol errors and transport ones alike. */
function resultOf(line: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw hostError("malformed", `unparseable response: ${line.slice(0, 120)}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw hostError("malformed", "response was not an object");
  }
  const response = parsed as { result?: unknown; error?: { code?: unknown; message?: unknown } };
  if (response.error) {
    const code = typeof response.error.code === "string" ? response.error.code : "error";
    const message =
      typeof response.error.message === "string" ? response.error.message : "unknown host error";
    throw hostError(code, message);
  }
  return response.result;
}
