/**
 * Real servers send `null`, lists, and Link objects where the happy-path
 * fixtures have plain strings. Each payload here is trimmed from a live
 * response, so these tests fail if parsing gets strict about optional fields
 * again.
 */

import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

import { RemoteActivityPubClient } from "../../src/activitypub/remote-client.js";
import { WebFingerClient } from "../../src/discovery/webfinger.js";
import { server } from "../mocks/server.js";

const AS = "https://www.w3.org/ns/activitystreams";

function serveActor(host: string, actor: Record<string, unknown>, extraLink = {}) {
  server.use(
    http.get(`https://${host}/.well-known/webfinger`, () =>
      HttpResponse.json({
        subject: `acct:user@${host}`,
        links: [
          {
            rel: "http://webfinger.net/rel/profile-page",
            type: "text/html",
            href: `https://${host}/u/user`,
            ...extraLink,
          },
          { rel: "self", type: "application/activity+json", href: `https://${host}/u/user` },
        ],
      }),
    ),
    http.get(`https://${host}/u/user`, () =>
      HttpResponse.json({
        id: `https://${host}/u/user`,
        inbox: `https://${host}/u/user/inbox`,
        outbox: `https://${host}/u/user/outbox`,
        ...actor,
      }),
    ),
  );
}

describe("actor payloads from real platforms", () => {
  let client: WebFingerClient;
  beforeEach(() => {
    client = new WebFingerClient();
  });

  it("accepts Lemmy's `template: null` WebFinger links", async () => {
    serveActor("lemmy.test", { type: "Group", preferredUsername: "user" }, { template: null });
    const actor = await client.discoverActor("user@lemmy.test");
    expect(actor.type).toBe("Group");
  });

  it("accepts PeerTube's null summary, icon list and url list", async () => {
    serveActor("peertube.test", {
      type: "Person",
      summary: null,
      url: [{ type: "Link", mediaType: "text/html", href: "https://peertube.test/a/user" }],
      icon: [
        { type: "Image", mediaType: "image/png", height: 48, width: 48, url: "https://p.test/s" },
        { type: "Image", mediaType: "image/png", height: 600, width: 600, url: "https://p.test/l" },
      ],
    });
    const actor = await client.discoverActor("user@peertube.test");
    expect(actor.summary).toBeUndefined();
    expect(actor.url).toBe("https://peertube.test/a/user");
    expect(actor.icon?.url).toBe("https://p.test/s");
  });

  it("accepts Bridgy Fed's mixed url list and image list", async () => {
    serveActor("bridge.test", {
      type: "Person",
      url: ["https://bsky.app/profile/x", { type: "Link", rel: "canonical", href: "at://x" }],
      image: [{ type: "Image", url: "https://b.test/banner" }],
    });
    const actor = await client.discoverActor("user@bridge.test");
    expect(actor.url).toBe("https://bsky.app/profile/x");
    expect(actor.image?.url).toBe("https://b.test/banner");
  });

  it("still rejects an actor with no outbox", async () => {
    serveActor("broken.test", { type: "Person", outbox: null });
    await expect(client.discoverActor("user@broken.test")).rejects.toThrow();
  });
});

describe("post payloads from real platforms", () => {
  let client: RemoteActivityPubClient;
  beforeEach(() => {
    client = new RemoteActivityPubClient();
  });

  it("accepts an ordinary Mastodon note", async () => {
    server.use(
      http.get("https://masto.test/users/u/statuses/1", () =>
        HttpResponse.json({
          "@context": [AS, { ostatus: "http://ostatus.org#", quote: { "@type": "@id" } }],
          id: "https://masto.test/users/u/statuses/1",
          type: "Note",
          summary: null,
          inReplyTo: null,
          published: "2026-12-20T10:00:00Z",
          url: "https://masto.test/@u/1",
          attributedTo: "https://masto.test/users/u",
          to: [`${AS}#Public`],
          cc: ["https://masto.test/users/u/followers"],
          content: "<p>hello</p>",
          attachment: [{ type: "Link", href: "https://example.org/article" }],
          tag: [],
          likes: { id: "https://masto.test/l", type: "Collection", totalItems: 3 },
        }),
      ),
    );
    const post = await client.fetchObject("https://masto.test/users/u/statuses/1");
    expect(post.content).toBe("<p>hello</p>");
    expect(post.summary).toBeUndefined();
    expect(post.inReplyTo).toBeUndefined();
  });

  it("accepts a PeerTube video with attributedTo and url lists", async () => {
    server.use(
      http.get("https://tube.test/videos/watch/1", () =>
        HttpResponse.json({
          id: "https://tube.test/videos/watch/1",
          type: "Video",
          name: "A video",
          summary: null,
          content: "description",
          attributedTo: [
            { type: "Person", id: "https://tube.test/accounts/a" },
            { type: "Group", id: "https://tube.test/video-channels/c" },
          ],
          url: [
            { type: "Link", mediaType: "application/x-mpegURL", href: "https://tube.test/x.m3u8" },
            { type: "Link", mediaType: "text/html", href: "https://tube.test/w/1" },
          ],
        }),
      ),
    );
    const post = await client.fetchObject("https://tube.test/videos/watch/1");
    expect(post.url).toBe("https://tube.test/w/1");
    expect(post.attributedTo).toBe("https://tube.test/accounts/a");
  });

  it("fails once, with a readable message, when a required field is missing", async () => {
    let calls = 0;
    server.use(
      http.get("https://masto.test/bad", () => {
        calls++;
        return HttpResponse.json({ type: "Note" });
      }),
    );
    await expect(client.fetchObject("https://masto.test/bad")).rejects.toThrow(
      /unexpected response.*id/i,
    );
    expect(calls).toBe(1);
  });
});

describe("Mastodon reply paging", () => {
  const root = "https://masto.test/users/u/statuses/1";
  const note = (id: string, extra = {}) => ({
    id,
    type: "Note",
    content: `<p>${id}</p>`,
    ...extra,
  });
  // Mastodon inlines a `first` page holding only the author's own replies, and
  // keeps everyone else's behind that page's `next`.
  const replies = {
    id: `${root}/replies`,
    type: "Collection",
    first: {
      type: "CollectionPage",
      partOf: `${root}/replies`,
      next: `${root}/replies?only_other_accounts=true&page=true`,
      items: ["https://masto.test/users/u/statuses/2"],
    },
  };

  it("follows `first` and `next` to find replies", async () => {
    let rootFetches = 0;
    server.use(
      http.get(root, () => {
        rootFetches++;
        return HttpResponse.json(note(root, { replies }));
      }),
      http.get(`${root}/replies`, ({ request }) =>
        new URL(request.url).searchParams.has("only_other_accounts")
          ? HttpResponse.json({
              id: request.url,
              type: "CollectionPage",
              items: [
                "https://remote.test/users/r/statuses/9",
                note("https://masto.test/users/v/statuses/3", { summary: null }),
              ],
            })
          : HttpResponse.json(replies),
      ),
      http.get("https://masto.test/users/u/statuses/2", () =>
        HttpResponse.json(note("https://masto.test/users/u/statuses/2", { inReplyTo: root })),
      ),
    );
    const thread = await new RemoteActivityPubClient().fetchPostThread(root);
    expect(thread.replies.map((r) => r.id)).toEqual([
      "https://masto.test/users/u/statuses/2",
      "https://remote.test/users/r/statuses/9",
      "https://masto.test/users/v/statuses/3",
    ]);
    // Cross-origin replies stay stubs by default.
    expect(thread.replies[1]).toMatchObject({ crossOrigin: true, fetched: false });
    expect(thread.totalReplies).toBe(3);
    expect(rootFetches).toBe(1);
  });

  it("moves on from a page that repeats the collection's `first` link", async () => {
    const page = (n: number, extra = {}) => ({
      id: `${root}/replies?p=${n}`,
      type: "OrderedCollectionPage",
      first: `${root}/replies?p=1`,
      orderedItems: [note(`https://masto.test/n/${n}`)],
      ...extra,
    });
    server.use(
      http.get(root, () => HttpResponse.json(note(root, { replies: `${root}/replies` }))),
      http.get(`${root}/replies`, ({ request }) => {
        const p = new URL(request.url).searchParams.get("p");
        if (p === "1") return HttpResponse.json(page(1, { next: `${root}/replies?p=2` }));
        if (p === "2") return HttpResponse.json(page(2));
        return HttpResponse.json({
          id: `${root}/replies`,
          type: "OrderedCollection",
          first: `${root}/replies?p=1`,
        });
      }),
    );
    const thread = await new RemoteActivityPubClient().fetchPostThread(root);
    expect(thread.replies.map((r) => r.id)).toEqual([
      "https://masto.test/n/1",
      "https://masto.test/n/2",
    ]);
  });

  it("does not follow a `next` page to another origin", async () => {
    let beaconed = false;
    server.use(
      http.get(root, () =>
        HttpResponse.json(
          note(root, {
            replies: { ...replies, first: { ...replies.first, next: "https://evil.test/p" } },
          }),
        ),
      ),
      http.get("https://masto.test/users/u/statuses/2", () =>
        HttpResponse.json(note("https://masto.test/users/u/statuses/2")),
      ),
      http.get("https://evil.test/p", () => {
        beaconed = true;
        return HttpResponse.json({ id: "https://evil.test/p", type: "CollectionPage", items: [] });
      }),
    );
    const thread = await new RemoteActivityPubClient().fetchPostThread(root);
    expect(thread.replies).toHaveLength(1);
    expect(beaconed).toBe(false);
  });

  it("stops on a collection whose pages loop forever", async () => {
    let pages = 0;
    server.use(
      http.get(root, () => HttpResponse.json(note(root, { replies: `${root}/replies` }))),
      http.get(`${root}/replies`, () => {
        pages++;
        return HttpResponse.json({
          id: `${root}/replies`,
          type: "CollectionPage",
          items: [],
          next: `${root}/replies?p=${pages}`,
        });
      }),
    );
    const thread = await new RemoteActivityPubClient().fetchPostThread(root);
    expect(thread.replies).toHaveLength(0);
    expect(pages).toBeLessThanOrEqual(5);
  });
});

describe("instance info across platforms", () => {
  const nodeInfo = (host: string, name: string, version: string) => [
    http.get(`https://${host}/.well-known/nodeinfo`, () =>
      HttpResponse.json({
        links: [
          {
            rel: "http://nodeinfo.diaspora.software/ns/schema/2.1",
            href: `https://${host}/nodeinfo/2.1`,
          },
        ],
      }),
    ),
    http.get(`https://${host}/nodeinfo/2.1`, () =>
      HttpResponse.json({
        version: "2.1",
        software: { name, version },
        protocols: ["activitypub"],
        openRegistrations: true,
      }),
    ),
  ];

  it("accepts Pleroma's `contact_account: null`", async () => {
    server.use(
      http.get("https://plero.test/api/v1/instance", () =>
        HttpResponse.json({
          version: "2.7.2 (compatible; Pleroma 2.9.1)",
          description: null,
          contact_account: null,
          stats: { user_count: 5, status_count: null, domain_count: 9 },
        }),
      ),
    );
    const info = await new RemoteActivityPubClient().getInstanceInfo("plero.test");
    expect(info.contact_account).toBeUndefined();
    expect(info.stats?.user_count).toBe(5);
  });

  it("names the real software behind a Mastodon-compatible API", async () => {
    server.use(
      http.get("https://pixel.test/api/v1/instance", () =>
        HttpResponse.json({ version: "3.5.3 (compatible; Pixelfed 0.16.0)" }),
      ),
      ...nodeInfo("pixel.test", "pixelfed", "0.16.0"),
    );
    const info = await new RemoteActivityPubClient().getInstanceInfo("pixel.test");
    expect(info.software).toBe("pixelfed");
  });

  it("falls back to NodeInfo for servers without a Mastodon or Misskey API", async () => {
    server.use(
      http.get("https://lem.test/api/v1/instance", () => new HttpResponse(null, { status: 404 })),
      http.get("https://lem.test/api/meta", () => new HttpResponse(null, { status: 404 })),
      http.get("https://lem.test/nodeinfo/2.0", () => new HttpResponse(null, { status: 404 })),
      ...nodeInfo("lem.test", "lemmy", "0.19.12"),
    );
    const info = await new RemoteActivityPubClient().getInstanceInfo("lem.test");
    expect(info).toMatchObject({
      domain: "lem.test",
      software: "lemmy",
      version: "0.19.12",
      registrations: true,
    });
  });
});
