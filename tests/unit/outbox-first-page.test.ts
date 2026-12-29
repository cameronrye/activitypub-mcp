/**
 * Mastodon, Misskey, and others answer an outbox URL with only a total and a
 * link to the first page. A timeline read has to open that page, or the first
 * call returns no posts.
 */

import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

import { RemoteActivityPubClient } from "../../src/activitypub/remote-client.js";
import { server } from "../mocks/server.js";

const HOST = "https://paged.test";
const ACTOR = `${HOST}/users/u`;
const OUTBOX = `${ACTOR}/outbox`;
const FIRST = `${OUTBOX}?page=true`;
const NEXT = `${OUTBOX}?max_id=5&page=true`;
const create = (n: number) => ({ type: "Create", id: `${ACTOR}/statuses/${n}/activity` });

const root = { id: OUTBOX, type: "OrderedCollection", totalItems: 42, first: FIRST };
const page = {
  id: FIRST,
  type: "OrderedCollectionPage",
  partOf: OUTBOX,
  next: NEXT,
  orderedItems: [create(6), create(5)],
};

function outbox(rootBody: object, pageResponse: () => Response = () => HttpResponse.json(page)) {
  const pagesAsked: URL[] = [];
  server.use(
    http.get(`${HOST}/.well-known/webfinger`, () =>
      HttpResponse.json({
        subject: "acct:u@paged.test",
        links: [{ rel: "self", type: "application/activity+json", href: ACTOR }],
      }),
    ),
    http.get(ACTOR, () =>
      HttpResponse.json({
        id: ACTOR,
        type: "Person",
        preferredUsername: "u",
        inbox: `${ACTOR}/inbox`,
        outbox: OUTBOX,
      }),
    ),
    http.get(OUTBOX, ({ request }) => {
      const url = new URL(request.url);
      if (!url.searchParams.has("page")) return HttpResponse.json(rootBody);
      pagesAsked.push(url);
      return pageResponse();
    }),
  );
  return pagesAsked;
}

const read = (options = {}) =>
  new RemoteActivityPubClient().fetchActorOutboxPaginated("u@paged.test", options);

describe("reading a timeline without a cursor", () => {
  it("returns the posts from the first page", async () => {
    outbox(root);
    expect(await read()).toMatchObject({
      items: [create(6), create(5)],
      totalItems: 42,
      collectionId: OUTBOX,
      hasMore: true,
      nextCursor: NEXT,
    });
  });

  it("applies the ID filters to the page that holds the posts", async () => {
    const asked = outbox(root);
    await read({ maxId: "9", sinceId: "2" });
    expect(asked).toHaveLength(1);
    expect(asked[0].searchParams.get("max_id")).toBe("9");
    expect(asked[0].searchParams.get("since_id")).toBe("2");
  });

  it("uses a first page that is embedded in the outbox", async () => {
    const { id: _id, ...embedded } = page;
    const asked = outbox({ ...root, first: embedded });
    expect(await read()).toMatchObject({ items: [create(6), create(5)], nextCursor: NEXT });
    expect(asked).toHaveLength(0);
  });

  it("reports the end, not another page, when the account has no posts", async () => {
    outbox({ ...root, totalItems: 0 }, () =>
      HttpResponse.json({ id: FIRST, type: "OrderedCollectionPage", orderedItems: [] }),
    );
    const timeline = await read();
    expect(timeline).toMatchObject({ items: [], totalItems: 0, hasMore: false });
    expect(timeline.nextCursor).toBeUndefined();
  });

  it("does not open a first page on another origin", async () => {
    const other = vi.fn(() => HttpResponse.json(page));
    server.use(http.get("https://elsewhere.test/outbox", other));
    outbox({ ...root, first: "https://elsewhere.test/outbox" });
    await expect(read()).rejects.toThrow(/does not match actor's outbox origin/);
    expect(other).not.toHaveBeenCalled();
  });

  it("reports a first page that can't be read instead of an empty timeline", async () => {
    outbox(root, () => new HttpResponse(null, { status: 404 }));
    await expect(read()).rejects.toThrow(/404/);
  });

  it("falls back to the REST API when only the first page is refused", async () => {
    outbox(root, () => HttpResponse.json({ error: "Request not signed" }, { status: 401 }));
    server.use(
      http.get(`${HOST}/api/v1/accounts/lookup`, () =>
        HttpResponse.json({ id: "1", username: "u", acct: "u", uri: ACTOR }),
      ),
      http.get(`${HOST}/api/v1/accounts/1/statuses`, () =>
        HttpResponse.json([{ id: "6", uri: `${ACTOR}/statuses/6`, content: "hi" }]),
      ),
    );
    expect((await read()).items).toMatchObject([{ type: "Create", id: `${ACTOR}/statuses/6` }]);
  });
});

describe("the remote-timeline resource", () => {
  it("includes the posts from the first page", async () => {
    outbox(root);
    const timeline = await new RemoteActivityPubClient().fetchActorOutbox("u@paged.test");
    expect(timeline).toMatchObject({
      id: OUTBOX,
      type: "OrderedCollection",
      totalItems: 42,
      next: NEXT,
      orderedItems: [create(6), create(5)],
    });
  });
});
