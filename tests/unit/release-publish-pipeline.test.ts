import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The npm and MCP registry publish steps only run on a real release, so a
 * mistake here is otherwise found when a release fails halfway through.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOWS = path.join(ROOT, ".github/workflows");

/** A workflow's text without comment lines, which may name what was removed. */
function readWorkflow(file: string): string {
  return readFileSync(path.join(WORKFLOWS, file), "utf-8")
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

/** One job's block: from its two-space key to the next one. */
function job(workflow: string, name: string): string {
  const lines = workflow.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  expect(start, `job ${name} exists`).toBeGreaterThan(-1);
  const length = lines.slice(start + 1).findIndex((line) => /^ {2}\S/.test(line));
  return lines.slice(start, length === -1 ? undefined : start + 1 + length).join("\n");
}

describe("npm trusted publishing", () => {
  const publish = job(readWorkflow("release.yml"), "publish-npm");
  const caller = job(readWorkflow("auto-release.yml"), "release");

  it("uses a Node line that bundles npm 11.5.1 or later", () => {
    // Node 22 still bundles npm 10, which cannot exchange the OIDC token.
    const major = Number(publish.match(/node-version: '(\d+)\.x'/)?.[1]);
    expect(major).toBeGreaterThanOrEqual(24);
  });

  it("can request an OIDC token in both the calling and the called workflow", () => {
    expect(publish).toMatch(/id-token: write/);
    expect(caller).toMatch(/id-token: write/);
  });

  it("does not restore a shared cache into the job that publishes", () => {
    expect(publish).not.toMatch(/cache: 'npm'/);
    expect(publish).toMatch(/package-manager-cache: false/);
  });

  it("uses no stored publish token in any workflow", () => {
    for (const file of readdirSync(WORKFLOWS)) {
      expect(readWorkflow(file), file).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|secrets: inherit/);
    }
  });
});

describe("MCP registry publish", () => {
  it("waits for the npm version before publishing to the registry", () => {
    const publish = job(readWorkflow("publish-mcp.yml"), "publish");
    const wait = publish.indexOf("node scripts/wait-for-npm-version.js");
    expect(wait).toBeGreaterThan(-1);
    expect(wait).toBeLessThan(publish.indexOf("mcp-publisher login"));
  });
});
