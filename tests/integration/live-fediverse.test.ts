/**
 * Integration tests for Fediverse interactions with live data.
 *
 * These tests hit real fediverse endpoints to validate WebFinger lookups,
 * actor discovery, timelines, and threads against what servers send today.
 *
 * The hosts are chosen for how they treat unsigned requests:
 *   - fosstodon.org answers plain ActivityPub.
 *   - mastodon.social refuses actor fetches (the Mastodon 5 default), so the
 *     profile comes from its REST API and the outbox from ActivityPub.
 *   - hachyderm.io refuses every ActivityPub fetch, so everything is REST.
 *
 * Run with: npm run test:integration
 */

import { describe, expect, it, type TestContext } from "vitest";
import { RemoteActivityPubClient } from "../../src/activitypub/remote-client.js";
import { summarizeOutboxItem } from "../../src/mcp/tools.js";

const live = describe.skipIf(!process.env.RUN_INTEGRATION_TESTS);

const OPEN = "fosstodon@fosstodon.org";
const ACTOR_RESTRICTED = "Mastodon@mastodon.social";
const FULLY_RESTRICTED = "nova@hachyderm.io";

const OUTAGE = /timed out|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|\b429\b|\b5\d\d\b/;

/**
 * Skip, rather than fail, when a smaller server is down or rate-limiting. A
 * refusal (4xx) or an unreadable response still fails: that is what these tests
 * are for. The two main hosts don't use this, so a broken client can't pass by
 * skipping everything.
 */
async function unlessDown<T>(context: TestContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (OUTAGE.test(String(error))) context.skip(`host unavailable: ${error}`);
    throw error;
  }
}

live("actors", () => {
  const client = new RemoteActivityPubClient();

  it("reads an actor document, including its public key", async () => {
    const actor = await client.fetchRemoteActor(OPEN);
    expect(actor.id).toContain("fosstodon.org");
    expect(actor.preferredUsername?.toLowerCase()).toBe("fosstodon");
    expect(actor.publicKey?.publicKeyPem).toContain("PUBLIC KEY");
  });

  it.each([ACTOR_RESTRICTED, `@${ACTOR_RESTRICTED}`])(
    "reads %s without signing",
    async (handle) => {
      const actor = await client.fetchRemoteActor(handle);
      expect(actor.id).toContain("mastodon.social");
      expect(actor.preferredUsername?.toLowerCase()).toBe("mastodon");
      expect(actor.name).toBeTruthy();
      expect(actor.inbox).toMatch(/^https:/);
      expect(actor.outbox).toMatch(/^https:/);
    },
  );

  it.for([
    ["Misskey", "syuilo@misskey.io"],
    ["Lemmy", "fediverse@lemmy.world"],
    ["PeerTube", "framasoft@framatube.org"],
  ] as const)("reads a %s actor", async ([, handle], context) => {
    const actor = await unlessDown(context, () => client.fetchRemoteActor(handle));
    expect(actor.id).toContain(handle.split("@")[1]);
    expect(actor.outbox).toMatch(/^https:/);
  });

  it("rejects a malformed handle", async () => {
    await expect(client.fetchRemoteActor("invalid-no-domain")).rejects.toThrow();
  });

  it("rejects an account that does not exist", async () => {
    await expect(
      client.fetchRemoteActor("definitely-not-a-real-account-xyz123@mastodon.social"),
    ).rejects.toThrow(/404/);
  });
});

live("timelines and threads", () => {
  const client = new RemoteActivityPubClient();

  /** The first page that has posts; an ActivityPub outbox starts with only a cursor. */
  async function firstPosts(handle: string) {
    const page = await client.fetchActorOutboxPaginated(handle, { limit: 5 });
    if (page.items.length > 0 || !page.nextCursor) return page;
    return client.fetchActorOutboxPaginated(handle, { limit: 5, cursor: page.nextCursor });
  }

  async function expectReadableThread(handle: string) {
    const { items } = await firstPosts(handle);
    const posts = items.map(summarizeOutboxItem);
    expect(posts.length).toBeGreaterThan(0);
    const url = posts.find((post) => post.type !== "Announce")?.url;
    // An account that has only boosted lately has no thread of its own to read.
    if (!url) return;
    const thread = await client.fetchPostThread(url, { depth: 1, maxReplies: 3 });
    expect(thread.post.id).toMatch(/^https:/);
    expect(thread.post.attributedTo).toContain(handle.split("@")[1]);
    expect(thread.replies.length).toBeLessThanOrEqual(3);
  }

  it("goes from a timeline to a thread on an open server", async () => {
    await expectReadableThread(OPEN);
  });

  it("goes from a timeline to a thread when actor fetches are refused", async () => {
    await expectReadableThread(ACTOR_RESTRICTED);
  });

  it("goes from a timeline to a thread when all ActivityPub fetches are refused", async (context) => {
    await unlessDown(context, () => expectReadableThread(FULLY_RESTRICTED));
  });
});

live("instance info", () => {
  const client = new RemoteActivityPubClient();

  it("reads Mastodon instances", async () => {
    const [social, fosstodon] = await Promise.all([
      client.getInstanceInfo("mastodon.social"),
      client.getInstanceInfo("fosstodon.org"),
    ]);
    expect(social).toMatchObject({ domain: "mastodon.social", software: "mastodon" });
    expect(social.stats?.user_count).toBeGreaterThan(0);
    expect(fosstodon).toMatchObject({ domain: "fosstodon.org", software: "mastodon" });
  });

  it("names software that is not Mastodon", async (context) => {
    const info = await unlessDown(context, () => client.getInstanceInfo("lemmy.world"));
    expect(info.software).toBe("lemmy");
  });

  it("rejects a domain that does not exist", async () => {
    await expect(client.getInstanceInfo("not-a-real-domain-xyz.invalid")).rejects.toThrow();
  });
});

live("instance API", () => {
  const client = new RemoteActivityPubClient();

  it("searches accounts", async () => {
    const results = (await client.searchInstance("mastodon.social", "Mastodon", "accounts")) as {
      accounts?: unknown[];
    };
    expect(results.accounts?.length).toBeGreaterThan(0);
  });

  it("reads trending posts where the public timeline needs a login", async () => {
    const { posts } = await client.fetchTrendingPosts("mastodon.social", { limit: 3 });
    expect(posts.length).toBeGreaterThan(0);
  });
});
