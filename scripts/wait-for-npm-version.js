#!/usr/bin/env node

/**
 * Wait until npm serves the package version named in server.json.
 *
 * npm accepts an upload and then processes it for a few minutes before anyone
 * can download it. The MCP registry looks the version up on npm, so publishing
 * there too early fails with "version was not found".
 *
 * Usage:
 *   node scripts/wait-for-npm-version.js [server.json]
 */

import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const REGISTRY = process.env.NPM_REGISTRY_URL ?? "https://registry.npmjs.org";
const TIMEOUT_MS = Number(process.env.WAIT_TIMEOUT_MS ?? 15 * 60 * 1000);
const INTERVAL_MS = Number(process.env.WAIT_INTERVAL_MS ?? 10 * 1000);

/** The HTTP status for a URL, or the reason there is none. */
async function check(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    return response.status;
  } catch (error) {
    return error.cause?.code ?? error.name;
  }
}

const manifest = JSON.parse(readFileSync(process.argv[2] ?? "server.json", "utf-8"));
const target = manifest.packages?.find((entry) => entry.registryType === "npm");
if (!target) {
  console.error("wait-for-npm-version: no npm package in server.json");
  process.exit(1);
}

const name = `${target.identifier}@${target.version}`;
const url = `${REGISTRY}/${target.identifier}/${target.version}`;
const deadline = Date.now() + TIMEOUT_MS;

let status = await check(url);
while (status !== 200 && Date.now() < deadline) {
  console.log(`Waiting for npm to serve ${name} (last answer: ${status})`);
  await sleep(INTERVAL_MS);
  status = await check(url);
}

if (status !== 200) {
  console.error(`::error::npm still does not serve ${name} (last answer: ${status})`);
  process.exit(1);
}
console.log(`npm serves ${name}`);
