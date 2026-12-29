import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * npm accepts an upload and then takes a few minutes to serve it, and the MCP
 * registry rejects a version npm does not serve yet.
 */
const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../scripts/wait-for-npm-version.js",
);

let dir: string;
let server: Server;
let requests: string[];
let statuses: number[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "wait-for-npm-"));
  requests = [];
  statuses = [200];
  server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.statusCode = (statuses.length > 1 ? statuses.shift() : statuses[0]) ?? 500;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

function run(manifest: unknown, timeoutMs = 5000): Promise<{ code: number | null; out: string }> {
  const file = path.join(dir, "server.json");
  writeFileSync(file, JSON.stringify(manifest));
  const child = spawn(process.execPath, [SCRIPT, file], {
    env: {
      ...process.env,
      NPM_REGISTRY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      WAIT_TIMEOUT_MS: String(timeoutMs),
      WAIT_INTERVAL_MS: "20",
    },
  });
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk) => {
    out += chunk;
  });
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
}

const manifest = {
  packages: [{ registryType: "npm", identifier: "some-package", version: "1.2.3" }],
};

describe("wait-for-npm-version", () => {
  it("keeps checking until npm serves the version in server.json", async () => {
    statuses = [404, 404, 200];
    const { code, out } = await run(manifest);
    expect(out).toContain("some-package@1.2.3");
    expect(code).toBe(0);
    expect(requests).toEqual(Array(3).fill("/some-package/1.2.3"));
  });

  it("keeps checking through a registry error", async () => {
    statuses = [503, 200];
    expect((await run(manifest)).code).toBe(0);
  });

  it("fails and names the version when npm never serves it", async () => {
    statuses = [404];
    const { code, out } = await run(manifest, 200);
    expect(code).toBe(1);
    expect(out).toMatch(/some-package@1\.2\.3.*404/);
  });

  it("fails at once when server.json lists no npm package", async () => {
    const { code, out } = await run({ packages: [] });
    expect(code).toBe(1);
    expect(out).toMatch(/no npm package/i);
    expect(requests).toEqual([]);
  });
});
