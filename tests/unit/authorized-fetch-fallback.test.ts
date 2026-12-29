/**
 * Mastodon 5 rejects unsigned actor fetches by default ("authorized fetch"), and
 * stricter servers reject unsigned outbox and post fetches too. The same public
 * data is still served anonymously by the REST API, so reads fall back to it.
 */

import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

import { RemoteActivityPubClient } from "../../src/activitypub/remote-client.js";
import { WebFingerClient } from "../../src/discovery/webfinger.js";
import { getErrorSuggestion } from "../../src/utils/errors.js";
import { server } from "../mocks/server.js";

const HOST = "https://secure.test";
const ACTOR = `${HOST}/users/nova`;
const denied = () => HttpResponse.json({ error: "Request not signed" }, { status: 401 });

const account = {
  id: "108",
  username: "nova",
  acct: "nova",
  display_name: "Nova",
  bot: false,
  group: false,
  note: "<p>bio</p>",
  url: `${HOST}/@nova`,
  uri: ACTOR,
  avatar: `${HOST}/a.png`,
  header: `${HOST}/h.png`,
};

const status = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  uri: `${ACTOR}/statuses/${id}`,
  url: `${HOST}/@nova/${id}`,
  created_at: "2026-12-20T10:00:00.000Z",
  content: `<p>post ${id}</p>`,
  spoiler_text: "",
  in_reply_to_id: null,
  reblog: null,
  account,
  ...extra,
});

function secureServer(lookup: () => Response = () => HttpResponse.json(account)) {
  server.use(
    http.get(`${HOST}/.well-known/webfinger`, () =>
      HttpResponse.json({
        subject: "acct:nova@secure.test",
        links: [{ rel: "self", type: "application/activity+json", href: ACTOR }],
      }),
    ),
    http.get(ACTOR, denied),
    http.get(`${ACTOR}/outbox`, denied),
    http.get(`${HOST}/api/v1/accounts/lookup`, lookup),
  );
}

describe("actor lookup on authorized-fetch servers", () => {
  it("builds the actor from the public REST API", async () => {
    secureServer();
    const actor = await new WebFingerClient().discoverActor("nova@secure.test");
    expect(actor).toMatchObject({
      id: ACTOR,
      type: "Person",
      preferredUsername: "nova",
      name: "Nova",
      summary: "<p>bio</p>",
      url: `${HOST}/@nova`,
      inbox: `${ACTOR}/inbox`,
      outbox: `${ACTOR}/outbox`,
      followers: `${ACTOR}/followers`,
      following: `${ACTOR}/following`,
    });
  });

  it("rejects a REST account that is not the actor WebFinger named", async () => {
    secureServer(() => HttpResponse.json({ ...account, uri: `${HOST}/users/someone-else` }));
    await expect(new WebFingerClient().discoverActor("nova@secure.test")).rejects.toThrow(
      "Failed to fetch actor: 401",
    );
  });

  it("explains the restriction when the REST API is closed too", async () => {
    secureServer(denied);
    const error = await new WebFingerClient()
      .discoverActor("nova@secure.test")
      .catch((e: Error) => e);
    expect((error as Error).message).toMatch(/Failed to fetch actor: 401.*signed requests/);
    expect(getErrorSuggestion((error as Error).message)).toMatch(/anonymous/i);
  });

  it("does not mask other failures", async () => {
    const lookup = vi.fn(() => HttpResponse.json(account));
    secureServer(lookup);
    server.use(http.get(ACTOR, () => new HttpResponse(null, { status: 404 })));
    await expect(new WebFingerClient().discoverActor("nova@secure.test")).rejects.toThrow("404");
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe("timeline on authorized-fetch servers", () => {
  it("reads posts from the REST API and pages through them", async () => {
    secureServer();
    const seen: Array<string | null> = [];
    server.use(
      http.get(`${HOST}/api/v1/accounts/108/statuses`, ({ request }) => {
        const maxId = new URL(request.url).searchParams.get("max_id");
        seen.push(maxId);
        return HttpResponse.json(
          maxId
            ? [status("1")]
            : [
                status("3", { spoiler_text: "food" }),
                status("2", {
                  content: "",
                  reblog: { ...status("77"), uri: "https://other.test/users/x/statuses/77" },
                }),
              ],
        );
      }),
    );

    const client = new RemoteActivityPubClient();
    const first = await client.fetchActorOutboxPaginated("nova@secure.test", { limit: 2 });
    expect(first.items).toMatchObject([
      {
        type: "Create",
        object: {
          type: "Note",
          url: `${HOST}/@nova/3`,
          content: "<p>post 3</p>",
          summary: "food",
        },
      },
      { type: "Announce", object: "https://other.test/users/x/statuses/77" },
    ]);
    expect(first.hasMore).toBe(true);

    const second = await client.fetchActorOutboxPaginated("nova@secure.test", {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.items).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(seen).toEqual([null, "2"]);
  });

  it("keeps paging when more posts are requested than the server returns at once", async () => {
    secureServer();
    let asked: string | null = null;
    server.use(
      http.get(`${HOST}/api/v1/accounts/108/statuses`, ({ request }) => {
        asked = new URL(request.url).searchParams.get("limit");
        // Mastodon silently caps a page at 40.
        return HttpResponse.json(Array.from({ length: 40 }, (_, i) => status(String(100 - i))));
      }),
    );
    const page = await new RemoteActivityPubClient().fetchActorOutboxPaginated("nova@secure.test", {
      limit: 50,
    });
    expect(asked).toBe("40");
    expect(page.items).toHaveLength(40);
    expect(page.hasMore).toBe(true);
  });

  it("serves the remote-timeline resource path the same way", async () => {
    secureServer();
    server.use(
      http.get(`${HOST}/api/v1/accounts/108/statuses`, () => HttpResponse.json([status("3")])),
    );
    const outbox = await new RemoteActivityPubClient().fetchActorOutbox("nova@secure.test", 5);
    expect(outbox.type).toBe("OrderedCollection");
    expect(outbox.orderedItems).toHaveLength(1);
  });
});

describe("thread on authorized-fetch servers", () => {
  it.each([
    ["ActivityPub URL", `${ACTOR}/statuses/10`],
    ["web URL", `${HOST}/@nova/10`],
  ])("reads the thread from the REST API for an %s", async (_name, url) => {
    server.use(
      http.get(`${ACTOR}/statuses/10`, denied),
      http.get(`${HOST}/@nova/10`, denied),
      http.get(`${HOST}/api/v1/statuses/10`, () =>
        HttpResponse.json(status("10", { in_reply_to_id: "9" })),
      ),
      http.get(`${HOST}/api/v1/statuses/10/context`, () =>
        HttpResponse.json({
          ancestors: [status("9")],
          descendants: [
            status("11", { in_reply_to_id: "10" }),
            status("12", { in_reply_to_id: "11" }),
            status("13", { in_reply_to_id: "12" }),
          ],
        }),
      ),
    );
    const thread = await new RemoteActivityPubClient().fetchPostThread(url, { depth: 2 });
    expect(thread.post.content).toBe("<p>post 10</p>");
    expect(thread.ancestors.map((a) => a.url)).toEqual([`${HOST}/@nova/9`]);
    // depth 2 keeps direct replies and their replies, not the third level.
    expect(thread.replies.map((r) => r.url)).toEqual([`${HOST}/@nova/11`, `${HOST}/@nova/12`]);
    expect(thread.totalReplies).toBe(3);
  });

  it("reports the original 401 when the REST API is closed too", async () => {
    server.use(
      http.get(`${ACTOR}/statuses/10`, denied),
      http.get(`${HOST}/api/v1/statuses/10`, denied),
    );
    await expect(
      new RemoteActivityPubClient().fetchPostThread(`${ACTOR}/statuses/10`),
    ).rejects.toThrow("HTTP 401");
  });
});

describe("instance API errors", () => {
  it("passes on the server's reason for refusing a public timeline", async () => {
    server.use(
      http.get(`${HOST}/api/v1/timelines/public`, () =>
        HttpResponse.json({ error: "This method requires an authenticated user" }, { status: 422 }),
      ),
    );
    const error = await new RemoteActivityPubClient()
      .fetchFederatedTimeline("secure.test")
      .catch((e: Error) => e);
    const { message } = error as Error;
    expect(message).toContain("HTTP 422");
    expect(message).toContain("requires an authenticated user");
    expect(getErrorSuggestion(message)).toMatch(/get-trending-posts/);
  });

  it("says when an instance has no trends API", async () => {
    server.use(
      http.get(`${HOST}/api/v1/trends/statuses`, () => new HttpResponse(null, { status: 404 })),
    );
    const error = await new RemoteActivityPubClient()
      .fetchTrendingPosts("secure.test")
      .catch((e: Error) => e);
    expect((error as Error).message).toMatch(/does not offer trends/);
    expect(getErrorSuggestion((error as Error).message)).not.toMatch(/username/);
  });
});
