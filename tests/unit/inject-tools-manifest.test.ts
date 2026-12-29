import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../scripts/inject-tools-manifest.js",
);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "inject-tools-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Run the script against a stand-in server that offers `count` default tools. */
function inject(count: number) {
  const tools = [
    ...Array.from({ length: count }, (_, i) => ({
      name: `tool-${i}`,
      title: `Tool ${i}`,
      description: `Does thing ${i}`,
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    })),
    { name: "delete-post", description: "Deletes", annotations: { destructiveHint: true } },
  ];
  const server = path.join(dir, "server.mjs");
  writeFileSync(
    server,
    `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id } = JSON.parse(line);
  if (id === 2) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: ${JSON.stringify(tools)} } }));
});`,
  );
  const manifest = path.join(dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ name: "x", tools: [] }));
  const { status } = spawnSync(process.execPath, [SCRIPT, manifest, server]);
  return { status, tools: JSON.parse(readFileSync(manifest, "utf-8")).tools };
}

describe("inject-tools-manifest", () => {
  it("writes only the tool fields the .mcpb manifest format allows", () => {
    // The official validator rejects any other key, such as inputSchema or title.
    const { status, tools } = inject(18);
    expect(status).toBe(0);
    expect(tools).toHaveLength(18);
    expect(tools[0]).toEqual({ name: "tool-0", description: "Does thing 0" });
  });

  it("leaves the manifest alone and fails when a default tool is missing", () => {
    expect(inject(17)).toEqual({ status: 1, tools: [] });
  });
});
