/**
 * Anonymous Mastodon REST reads, used when a server refuses unsigned
 * ActivityPub requests.
 *
 * Mastodon 5 answers unsigned actor fetches with 401 by default, and servers in
 * full authorized-fetch mode do the same for outboxes and posts. This client has
 * no signing key, but those servers still publish the same public data through
 * their REST API, so the ActivityPub reads fall back to it. Results are
 * converted to the ActivityPub shapes the callers already handle.
 *
 * Every request goes through guardedFetch (SSRF checks, operator blocklist,
 * timeout, size cap). A server that has closed its REST API as well simply
 * yields undefined, and the caller reports the original refusal.
 */

import type { ActivityPubActor } from "../discovery/webfinger.js";
import { guardedFetch } from "../utils/fetch-helpers.js";
import type { ActivityPubObject } from "./remote-client.js";

type Json = Record<string, unknown>;

export interface RestStatusPage {
  items: unknown[];
  nextCursor?: string;
}

export interface RestThread {
  post: ActivityPubObject;
  ancestors: ActivityPubObject[];
  replies: ActivityPubObject[];
  totalReplies: number;
}

function isRecord(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Remote ids end up in request paths, so accept only opaque id characters. */
function restId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
}

async function getJson(url: string): Promise<unknown> {
  try {
    const response = await guardedFetch(url);
    return response.ok ? response.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Look up a local account and check that it is the actor WebFinger named. Older
 * servers omit `uri`; for those the username has to match.
 */
async function lookupAccount(actorUrl: string, username: string): Promise<Json | undefined> {
  const url = new URL("/api/v1/accounts/lookup", actorUrl);
  url.searchParams.set("acct", username);
  const account = await getJson(url.toString());
  if (!isRecord(account)) return undefined;
  const isSameActor =
    account.uri === undefined
      ? String(account.acct).toLowerCase() === username.toLowerCase()
      : account.uri === actorUrl;
  return isSameActor ? account : undefined;
}

/** Fetch an actor's profile over REST, or undefined if it isn't available. */
export async function fetchActorFromRest(
  actorUrl: string,
  username: string,
): Promise<ActivityPubActor | undefined> {
  const account = await lookupAccount(actorUrl, username);
  if (!account) return undefined;
  const avatar = text(account.avatar);
  const header = text(account.header);
  // REST doesn't list the ActivityPub endpoints. Mastodon and the servers that
  // copy its API all place them directly under the actor id.
  return {
    id: actorUrl,
    type: account.group === true ? "Group" : account.bot === true ? "Service" : "Person",
    preferredUsername: text(account.username) ?? username,
    name: text(account.display_name),
    summary: text(account.note),
    url: text(account.url),
    icon: avatar ? { type: "Image", url: avatar } : undefined,
    image: header ? { type: "Image", url: header } : undefined,
    inbox: `${actorUrl}/inbox`,
    outbox: `${actorUrl}/outbox`,
    followers: `${actorUrl}/followers`,
    following: `${actorUrl}/following`,
  };
}

function toNote(status: unknown): ActivityPubObject | undefined {
  if (!isRecord(status)) return undefined;
  const id = text(status.uri);
  if (!id) return undefined;
  const account = isRecord(status.account) ? status.account : {};
  return {
    id,
    type: "Note",
    attributedTo: text(account.uri) ?? text(account.url),
    content: text(status.content),
    summary: text(status.spoiler_text),
    published: text(status.created_at),
    url: text(status.url) ?? id,
  };
}

/** Convert a status to the Create/Announce activity an outbox would hold. */
function toActivity(status: unknown): unknown {
  const note = toNote(status);
  if (!note) return undefined;
  const boosted = isRecord(status) && isRecord(status.reblog) ? text(status.reblog.uri) : undefined;
  return boosted
    ? { id: note.id, type: "Announce", published: note.published, object: boosted }
    : { id: note.id, type: "Create", published: note.published, object: note };
}

/** Mastodon's own cap. It shortens larger pages, which would look like the last one. */
const MAX_PAGE_SIZE = 40;

const PAGING_PARAMS = ["max_id", "min_id", "since_id"] as const;

/**
 * Fetch one page of an actor's public posts over REST.
 *
 * `pagingFrom` is the outbox URL (or a cursor this function returned earlier).
 * Only its paging parameters are used: the account is looked up again, so a
 * cursor can't attribute one account's posts to another.
 */
export async function fetchStatusesFromRest(
  actor: ActivityPubActor,
  limit: number,
  pagingFrom: URL,
): Promise<RestStatusPage | undefined> {
  if (!actor.preferredUsername) return undefined;
  const accountId = restId((await lookupAccount(actor.id, actor.preferredUsername))?.id);
  if (!accountId) return undefined;

  const pageSize = Math.min(limit, MAX_PAGE_SIZE);
  const url = new URL(`/api/v1/accounts/${accountId}/statuses`, actor.id);
  url.searchParams.set("limit", String(pageSize));
  for (const name of PAGING_PARAMS) {
    const value = pagingFrom.searchParams.get(name);
    if (value) url.searchParams.set(name, value);
  }

  const statuses = await getJson(url.toString());
  if (!Array.isArray(statuses)) return undefined;

  const last: unknown = statuses[statuses.length - 1];
  const lastId = isRecord(last) ? restId(last.id) : undefined;
  let nextCursor: string | undefined;
  if (statuses.length >= pageSize && lastId) {
    const next = new URL(url);
    for (const name of PAGING_PARAMS) next.searchParams.delete(name);
    next.searchParams.set("max_id", lastId);
    nextCursor = next.toString();
  }
  return {
    items: statuses
      .slice(0, limit)
      .map(toActivity)
      .filter((item) => item !== undefined),
    nextCursor,
  };
}

/** True for a paging cursor produced by {@link fetchStatusesFromRest}. */
export function isRestCursor(url: URL): boolean {
  return /^\/api\/v1\/accounts\/[^/]+\/statuses$/.test(url.pathname);
}

/**
 * Fetch a post and its conversation over REST. Works for Mastodon's ActivityPub
 * URLs (`/users/x/statuses/1`) and web URLs (`/@x/1`). Replies from other
 * servers are included as this server reports them; nothing is requested from
 * those servers.
 */
export async function fetchThreadFromRest(
  postUrl: string,
  depth: number,
  maxReplies: number,
): Promise<RestThread | undefined> {
  const statusId = new URL(postUrl).pathname.match(
    /\/(?:statuses|@[^/]+)\/([A-Za-z0-9_-]{1,64})\/?$/,
  )?.[1];
  if (!statusId) return undefined;

  const base = new URL(`/api/v1/statuses/${statusId}`, postUrl).toString();
  const [status, context] = await Promise.all([getJson(base), getJson(`${base}/context`)]);
  const post = toNote(status);
  if (!post) return undefined;

  const list = (key: string): unknown[] => {
    const value = isRecord(context) ? context[key] : undefined;
    return Array.isArray(value) ? value : [];
  };
  const descendants = list("descendants");

  // Parents come before their replies, so one pass is enough to find each level.
  const levels = new Map<unknown, number>([[statusId, 0]]);
  const replies: ActivityPubObject[] = [];
  for (const reply of descendants) {
    if (!isRecord(reply)) continue;
    const level = (levels.get(reply.in_reply_to_id) ?? 0) + 1;
    levels.set(reply.id, level);
    const note = level <= depth ? toNote(reply) : undefined;
    if (note && replies.length < maxReplies) replies.push(note);
  }

  return {
    post,
    ancestors: list("ancestors")
      .map(toNote)
      .filter((note) => note !== undefined),
    replies,
    totalReplies: descendants.length,
  };
}
