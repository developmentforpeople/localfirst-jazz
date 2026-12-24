// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// DFP: upstream arms a Cmd+J listener on import, with a link carrying `allowJazzInspector` or in
// development, and that shortcut opens inspector.jazz.tools with the account secret in the URL.
beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  window.location.hash = "";
});

test.each([
  [
    "a link with allowJazzInspector",
    "#/files?allowJazzInspector",
    "production",
  ],
  ["development", "", "development"],
])(
  "importing jazz-tools/browser listens to no key: %s",
  async (_name, hash, env) => {
    vi.stubEnv("NODE_ENV", env);
    window.location.hash = hash;
    const listen = vi.spyOn(window, "addEventListener");

    await import("../index.js");

    expect(listen.mock.calls.map(([type]) => type)).not.toContain("keydown");
  },
);
