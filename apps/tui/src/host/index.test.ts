/**
 * Host detection: which host wins when both are present, and which switch turns
 * which one off.
 *
 * These are pure `process.env` reads — no socket is opened, and `createHostClient`
 * is deliberately never called, so a developer running the suite inside a real
 * herdr or cmux session cannot have a fixture reach their own agent.
 *
 * Every case sets the WHOLE environment (see `withEnv`), because the interesting
 * state is a combination: the ambient one the developer happens to be in would
 * otherwise decide the answer.
 */

import { expect, test } from "bun:test";
import { detectHost, hostAvailability } from "./index";

const HOST_VARS = [
  "STAGE_NO_HOST",
  "STAGE_NO_HERDR",
  "STAGE_NO_CMUX",
  "HERDR_SOCKET_PATH",
  "HERDR_PANE_ID",
  "HERDR_TAB_ID",
  "HERDR_WORKSPACE_ID",
  "CMUX_SOCKET_PATH",
  "CMUX_SURFACE_ID",
] as const;

/** The full herdr environment. The socket path is never connected to here. */
const HERDR_ENV = {
  HERDR_SOCKET_PATH: "/tmp/stage-detect-herdr.sock",
  HERDR_PANE_ID: "w7A:p1",
  HERDR_TAB_ID: "w7A:t1",
  HERDR_WORKSPACE_ID: "w7A",
};

const CMUX_ENV = {
  CMUX_SOCKET_PATH: "/tmp/stage-detect-cmux.sock",
  CMUX_SURFACE_ID: "11111111-1111-4111-8111-111111111111",
};

/** Run `body` with EXACTLY `values` set of the host variables — every other one
 *  is removed, then all of them are restored. */
function withEnv<T>(values: Record<string, string>, body: () => T): T {
  const previous = HOST_VARS.map((name) => [name, process.env[name]] as const);
  for (const name of HOST_VARS) {
    delete process.env[name];
  }
  Object.assign(process.env, values);
  try {
    return body();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

test("BOTH hosts present: herdr wins, because it is the INNER one", () => {
  // The normal production shape — herdr is a multiplexer people run inside a
  // terminal app like cmux — and the one no other test can see, since every
  // live-host helper disables the other host by name. Detecting cmux first
  // would paste the review into the outer surface that hosts the whole herdr
  // session: stage's own screen.
  withEnv({ ...HERDR_ENV, ...CMUX_ENV }, () => {
    expect(detectHost()).toEqual({
      kind: "herdr",
      self: { paneId: "w7A:p1", tabId: "w7A:t1", workspaceId: "w7A" },
      socketPath: HERDR_ENV.HERDR_SOCKET_PATH,
    });
  });
});

test("with herdr switched off, the outer cmux surface is the target", () => {
  withEnv({ ...HERDR_ENV, ...CMUX_ENV, STAGE_NO_HERDR: "1" }, () => {
    expect(detectHost()).toEqual({
      kind: "cmux",
      surfaceId: CMUX_ENV.CMUX_SURFACE_ID,
      socketPath: CMUX_ENV.CMUX_SOCKET_PATH,
    });
  });
});

test("STAGE_NO_CMUX leaves herdr alone", () => {
  withEnv({ ...HERDR_ENV, ...CMUX_ENV, STAGE_NO_CMUX: "1" }, () => {
    expect(detectHost()?.kind).toBe("herdr");
  });
  withEnv({ ...CMUX_ENV, STAGE_NO_CMUX: "1" }, () => {
    expect(detectHost()).toBeNull();
  });
});

test("STAGE_NO_HOST is sugar for both per-host switches", () => {
  withEnv({ ...HERDR_ENV, ...CMUX_ENV, STAGE_NO_HOST: "1" }, () => {
    expect(detectHost()).toBeNull();
  });
});

test("a half-populated environment is no host at all", () => {
  // herdr's tab/workspace ids first appear in v0.7.0 and are the version floor:
  // below it a send cannot be aimed. cmux needs the surface it addresses us by.
  withEnv(
    {
      HERDR_SOCKET_PATH: HERDR_ENV.HERDR_SOCKET_PATH,
      HERDR_PANE_ID: HERDR_ENV.HERDR_PANE_ID,
      HERDR_WORKSPACE_ID: HERDR_ENV.HERDR_WORKSPACE_ID,
    },
    () => expect(detectHost()).toBeNull(),
  );
  withEnv({ CMUX_SOCKET_PATH: CMUX_ENV.CMUX_SOCKET_PATH }, () => expect(detectHost()).toBeNull());
  withEnv({}, () => expect(detectHost()).toBeNull());
});

test("the about row distinguishes 'you turned it off' from 'there is nothing here'", async () => {
  // Both answers are reached without a client, so no socket is touched — and
  // hostAvailability reads the environment synchronously, before its first
  // await, so restoring on the way out cannot race the answer.
  expect(await withEnv({}, () => hostAvailability())).toBe("not detected");
  expect(await withEnv({ ...HERDR_ENV, STAGE_NO_HOST: "1" }, () => hostAvailability())).toBe(
    "disabled (STAGE_NO_HOST)",
  );
  expect(await withEnv({ ...HERDR_ENV, STAGE_NO_HERDR: "1" }, () => hostAvailability())).toBe(
    "disabled (STAGE_NO_HERDR)",
  );
  expect(await withEnv({ ...CMUX_ENV, STAGE_NO_CMUX: "1" }, () => hostAvailability())).toBe(
    "disabled (STAGE_NO_CMUX)",
  );
  // A switch with no host behind it is not a suppression — there is nothing to
  // suppress, and claiming otherwise would tell the reviewer to unset a
  // variable that would change nothing.
  expect(await withEnv({ STAGE_NO_HERDR: "1" }, () => hostAvailability())).toBe("not detected");
});
