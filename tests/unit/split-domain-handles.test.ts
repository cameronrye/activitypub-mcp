/**
 * A handle's domain and the host that serves its profile can differ
 * (`@jon@vivaldi.net` lives on social.vivaldi.net). Any domain can claim any
 * profile, though, so the profile's own host has to confirm the handle.
 */

import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

import { WebFingerClient } from "../../src/discovery/webfinger.js";
import { instanceBlocklist } from "../../src/policy/instance-blocklist.js";
import { server } from "../mocks/server.js";

const HOST = "https://social.brand.test";
const ACTOR = `${HOST}/users/jon`;

const jrd = (subject: string, href: string) => ({
  subject,
  links: [{ rel: "self", type: "application/activity+json", href }],
});

/** `brand.test` points at ACTOR; `confirmation` is what ACTOR's host says about it. */
function splitDomain(confirmation: () => Response, href = ACTOR) {
  const actorFetched = vi.fn();
  const askedFor = vi.fn();
  server.use(
    http.get("https://brand.test/.well-known/webfinger", () =>
      HttpResponse.json(jrd("acct:jon@brand.test", href)),
    ),
    http.get(`${HOST}/.well-known/webfinger`, ({ request }) => {
      askedFor(new URL(request.url).searchParams.get("resource"));
      return confirmation();
    }),
    http.get(ACTOR, () => {
      actorFetched();
      return HttpResponse.json({
        id: ACTOR,
        type: "Person",
        preferredUsername: "jon",
        inbox: `${ACTOR}/inbox`,
        outbox: `${ACTOR}/outbox`,
      });
    }),
  );
  return { actorFetched, askedFor };
}

describe("handles whose profile lives on another host", () => {
  afterEach(() => instanceBlocklist.clear());

  it("accepts a handle that the profile's host confirms", async () => {
    const { askedFor } = splitDomain(() => HttpResponse.json(jrd("acct:jon@brand.test", ACTOR)));
    const actor = await new WebFingerClient().discoverActor("jon@brand.test");
    expect(actor.id).toBe(ACTOR);
    expect(askedFor).toHaveBeenCalledExactlyOnceWith("acct:jon@social.brand.test");
  });

  it("compares handles without regard to case", async () => {
    splitDomain(() => HttpResponse.json(jrd("acct:jon@brand.test", ACTOR)));
    const actor = await new WebFingerClient().discoverActor("Jon@Brand.test");
    expect(actor.id).toBe(ACTOR);
  });

  it.each([
    ["names its own handle instead", jrd("acct:jon@social.brand.test", ACTOR)],
    ["names a different user", jrd("acct:eve@brand.test", ACTOR)],
    ["points the handle at a different profile", jrd("acct:jon@brand.test", `${HOST}/users/eve`)],
    ["gives no profile", { subject: "acct:jon@brand.test", links: [] }],
  ])("rejects the handle when the profile's host %s", async (_case, body) => {
    const { actorFetched } = splitDomain(() => HttpResponse.json(body));
    await expect(new WebFingerClient().discoverActor("jon@brand.test")).rejects.toThrow(
      /spoofing detected/i,
    );
    expect(actorFetched).not.toHaveBeenCalled();
  });

  it("rejects the handle when the profile's host can't confirm it", async () => {
    const { actorFetched } = splitDomain(() => new HttpResponse(null, { status: 404 }));
    await expect(new WebFingerClient().discoverActor("jon@brand.test")).rejects.toThrow(
      /could not confirm.*404/i,
    );
    expect(actorFetched).not.toHaveBeenCalled();
  });

  it("applies the operator's blocklist to the profile's host", async () => {
    const { actorFetched, askedFor } = splitDomain(() =>
      HttpResponse.json(jrd("acct:jon@brand.test", ACTOR)),
    );
    instanceBlocklist.addBlock({
      domain: "social.brand.test",
      reason: "policy",
      addedAt: new Date().toISOString(),
    });
    await expect(new WebFingerClient().discoverActor("jon@brand.test")).rejects.toThrow(/block/i);
    expect(askedFor).not.toHaveBeenCalled();
    expect(actorFetched).not.toHaveBeenCalled();
  });

  it("rejects an unencrypted profile URL without contacting it", async () => {
    const { askedFor } = splitDomain(
      () => HttpResponse.json(jrd("acct:jon@brand.test", ACTOR)),
      ACTOR.replace("https:", "http:"),
    );
    await expect(new WebFingerClient().discoverActor("jon@brand.test")).rejects.toThrow(
      /spoofing detected/i,
    );
    expect(askedFor).not.toHaveBeenCalled();
  });
});
