import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import {
  CACHE_MAX_SIZE,
  CACHE_TTL,
  INSTANCE_BLOCKING_ENABLED,
  MAX_RESPONSE_SIZE,
  MAX_RETRIES,
  REQUEST_TIMEOUT,
  RETRY_BASE_DELAY,
  RETRY_MAX_DELAY,
  THREAD_CROSS_ORIGIN_FETCH,
  THREAD_MAX_DEPTH,
  THREAD_MAX_REPLIES,
  USER_AGENT,
} from "../config.js";
import { getInstanceSoftware } from "../discovery/nodeinfo.js";
import { type ActivityPubActor, webfingerClient } from "../discovery/webfinger.js";
import { getErrorMessage } from "../utils/errors.js";
import { blocklistHop, pinnedFetch, readJsonWithLimit } from "../utils/fetch-helpers.js";
import { LRUCache } from "../utils/lru-cache.js";
import { isRetryableStatus, parseRetryAfter } from "../utils/retry.js";
import { as2CollectionRef, as2Context, as2Iri, lenient } from "../validation/as2.js";
import { DomainSchema } from "../validation/schemas.js";
import { fetchStatusesFromRest, fetchThreadFromRest, isRestCursor } from "./mastodon-rest.js";
import {
  type NormalizedHashtag,
  type NormalizedPost,
  type PublicTimelineResult,
  resolveReadAdapter,
} from "./read-adapter.js";

const logger = getLogger(["activitypub-mcp", "remote-client"]);

/** Reply-collection pages to read per post, so a looping `next` can't run on. */
const MAX_REPLY_PAGES = 5;
/** Replies to fetch at once. */
const REPLY_CONCURRENCY = 5;

// Minimal Mastodon-compatible REST status shape: we only need the canonical
// ActivityPub identifier (`uri`) and the web `url` to resolve a thread.
const StatusUriSchema = z
  .object({
    uri: z.string().optional(),
    url: z.string().optional(),
  })
  .passthrough();

// ActivityPub Collection schema
const ActivityPubCollectionSchema = z.object({
  "@context": as2Context,
  id: z.string(),
  type: z.enum(["Collection", "OrderedCollection", "CollectionPage", "OrderedCollectionPage"]),
  totalItems: lenient(z.number()),
  first: as2CollectionRef,
  last: as2CollectionRef,
  next: as2Iri,
  prev: as2Iri,
  items: lenient(z.array(z.any())),
  orderedItems: lenient(z.array(z.any())),
  partOf: as2Iri,
});

export type ActivityPubCollection = z.infer<typeof ActivityPubCollectionSchema>;

/**
 * Pagination options for fetching collections
 */
export interface PaginationOptions {
  /** Maximum number of items to fetch */
  limit?: number;
  /** Cursor for the next page (URL or ID) */
  cursor?: string;
  /** Fetch items newer than this ID */
  minId?: string;
  /** Fetch items older than this ID */
  maxId?: string;
  /** Fetch items since this ID */
  sinceId?: string;
}

/**
 * Paginated response with navigation info
 */
export interface PaginatedCollection<T = unknown> {
  items: T[];
  totalItems?: number;
  hasMore: boolean;
  nextCursor?: string;
  prevCursor?: string;
  collectionId: string;
}

// ActivityPub Object schema (for posts/notes)
const ActivityPubObjectSchema = z.object({
  "@context": as2Context,
  id: z.string(),
  type: z.string(),
  attributedTo: as2Iri,
  content: lenient(z.string()),
  summary: lenient(z.string()),
  published: lenient(z.string()),
  updated: lenient(z.string()),
  url: as2Iri,
  // AS2 addressing: `to`/`cc` may be a single IRI string or an array of them
  // (e.g. `"to": "https://www.w3.org/ns/activitystreams#Public"`).
  to: lenient(z.union([z.string(), z.array(z.string())])),
  cc: lenient(z.union([z.string(), z.array(z.string())])),
  inReplyTo: as2Iri,
  replies: as2CollectionRef,
  likes: as2CollectionRef,
  shares: as2CollectionRef,
  tag: lenient(
    z.array(
      z.object({
        type: z.string(),
        name: lenient(z.string()),
        href: lenient(z.string()),
      }),
    ),
  ),
  // A Link attachment (Mastodon's link previews) has `href` where media has `url`.
  attachment: lenient(
    z.array(
      z.object({
        type: z.string(),
        mediaType: lenient(z.string()),
        url: as2Iri,
        href: lenient(z.string()),
        name: lenient(z.string()),
      }),
    ),
  ),
});

export type ActivityPubObject = z.infer<typeof ActivityPubObjectSchema>;

// Instance information schema
const InstanceInfoSchema = z.object({
  domain: z.string(),
  software: lenient(z.string()),
  version: lenient(z.string()),
  description: lenient(z.string()),
  languages: lenient(z.array(z.string())),
  registrations: lenient(z.boolean()),
  approval_required: lenient(z.boolean()),
  invites_enabled: lenient(z.boolean()),
  contact_account: lenient(
    z.object({
      id: z.string(),
      username: z.string(),
      display_name: lenient(z.string()),
    }),
  ),
  stats: lenient(
    z.object({
      user_count: lenient(z.number()),
      status_count: lenient(z.number()),
      domain_count: lenient(z.number()),
    }),
  ),
});

export type InstanceInfo = z.infer<typeof InstanceInfoSchema>;

/**
 * Client for interacting with remote ActivityPub servers.
 *
 * This client provides methods for fetching ActivityPub data from remote
 * servers, including actors, timelines, followers, and instance information.
 * It includes caching, retry logic with exponential backoff, SSRF protection,
 * and request deduplication to prevent redundant in-flight requests.
 */
/**
 * Cached response with ETag for conditional requests
 */
interface CachedResponse<T> {
  data: T;
  etag: string;
  cachedAt: number;
}

/** A non-2xx HTTP status that must NOT be retried (e.g. 404 Not Found, 401). */
class NonRetryableHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "NonRetryableHttpError";
  }
}

/** A retryable non-2xx HTTP status, carrying an optional Retry-After delay (ms). */
class RetryableHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RetryableHttpError";
  }
}

/** A 2xx response whose body isn't what the endpoint should return. */
class InvalidResponseError extends Error {
  constructor(issues: z.core.$ZodIssue[]) {
    const [issue] = issues;
    const field = issue?.path.join(".") || "(root)";
    super(`Unexpected response format: ${field}: ${issue?.message ?? "invalid"}`);
    this.name = "InvalidResponseError";
  }
}

/** The server refused an anonymous request, so the public REST API is worth a try. */
function isAccessDenied(error: unknown): boolean {
  return error instanceof NonRetryableHttpError && (error.status === 401 || error.status === 403);
}

export class RemoteActivityPubClient {
  private readonly requestTimeout = REQUEST_TIMEOUT;
  private readonly maxRetries = MAX_RETRIES;
  private readonly baseRetryDelay = RETRY_BASE_DELAY;
  private readonly maxRetryDelay = RETRY_MAX_DELAY;
  private readonly instanceCache: LRUCache<string, InstanceInfo>;
  /** In-flight requests map for deduplication */
  private readonly inFlightRequests: Map<string, Promise<unknown>> = new Map();
  /** ETag cache for conditional requests */
  private readonly etagCache: LRUCache<string, CachedResponse<unknown>>;

  /**
   * Creates a new RemoteActivityPubClient instance.
   */
  constructor() {
    this.instanceCache = new LRUCache<string, InstanceInfo>({
      maxSize: CACHE_MAX_SIZE,
      ttl: CACHE_TTL,
    });
    this.etagCache = new LRUCache<string, CachedResponse<unknown>>({
      maxSize: CACHE_MAX_SIZE,
      ttl: CACHE_TTL,
    });
  }

  /**
   * Calculates the delay for exponential backoff.
   *
   * @param attempt - The current attempt number (1-based)
   * @returns The delay in milliseconds
   */
  private calculateBackoffDelay(attempt: number): number {
    // Exponential backoff: baseDelay * 2^(attempt-1)
    const delay = this.baseRetryDelay * 2 ** (attempt - 1);
    // Cap at maxRetryDelay and add some jitter (0-10%)
    const jitter = Math.random() * 0.1 * delay;
    return Math.min(delay + jitter, this.maxRetryDelay);
  }

  /**
   * Fetch actor information from remote server.
   *
   * @param identifier - The actor identifier (e.g., user@domain.social)
   * @returns The ActivityPub actor data
   */
  async fetchRemoteActor(identifier: string): Promise<ActivityPubActor> {
    logger.info("Fetching remote actor", { identifier });

    try {
      return await webfingerClient.discoverActor(identifier);
    } catch (error) {
      logger.error("Failed to fetch remote actor", { identifier, error: getErrorMessage(error) });
      throw new Error(`Failed to fetch actor ${identifier}: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Fetch actor's outbox (timeline/posts)
   */
  async fetchActorOutbox(identifier: string, limit = 20): Promise<ActivityPubCollection> {
    // Validate limit parameter
    if (limit < 1 || limit > 100) {
      throw new Error("Limit must be between 1 and 100");
    }

    const actor = await this.fetchRemoteActor(identifier);

    if (!actor.outbox) {
      throw new Error(`Actor ${identifier} has no outbox`);
    }

    logger.info("Fetching actor outbox", {
      identifier,
      outbox: actor.outbox,
      limit,
    });

    const outboxUrl = new URL(actor.outbox);
    if (limit > 0) {
      outboxUrl.searchParams.set("limit", limit.toString());
    }

    try {
      return await this.fetchWithRetry(
        outboxUrl.toString(),
        {
          headers: {
            Accept:
              'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
            "User-Agent": USER_AGENT,
          },
        },
        ActivityPubCollectionSchema,
      );
    } catch (error) {
      const page = isAccessDenied(error)
        ? await fetchStatusesFromRest(actor, limit, outboxUrl)
        : undefined;
      if (!page) throw error;
      return { id: actor.outbox, type: "OrderedCollection", orderedItems: page.items };
    }
  }

  /**
   * Fetch actor's outbox with pagination support
   */
  async fetchActorOutboxPaginated(
    identifier: string,
    options: PaginationOptions = {},
  ): Promise<PaginatedCollection> {
    const { limit = 20, cursor, minId, maxId, sinceId } = options;

    // Validate limit parameter
    if (limit < 1 || limit > 100) {
      throw new Error("Limit must be between 1 and 100");
    }

    const actor = await this.fetchRemoteActor(identifier);

    if (!actor.outbox) {
      throw new Error(`Actor ${identifier} has no outbox`);
    }

    // Parse the actor's outbox URL to get the trusted origin
    const outboxUrl = new URL(actor.outbox);
    const trustedOrigin = outboxUrl.origin;

    // If cursor is provided, validate it belongs to the same origin as the outbox
    let fetchUrl: URL;
    if (cursor) {
      fetchUrl = new URL(cursor);
      // Security: Ensure cursor URL matches the actor's outbox origin to prevent SSRF
      if (fetchUrl.origin !== trustedOrigin) {
        throw new Error(
          `Invalid cursor URL: origin "${fetchUrl.origin}" does not match actor's outbox origin "${trustedOrigin}"`,
        );
      }
    } else {
      fetchUrl = outboxUrl;
    }

    // Apply caller-supplied filters only when no cursor was provided.
    // Cursor URLs already encode their own pagination state; overriding them
    // would corrupt the server-side pagination sequence.
    if (!cursor) {
      fetchUrl.searchParams.set("limit", limit.toString());
      if (minId) fetchUrl.searchParams.set("min_id", minId);
      if (maxId) fetchUrl.searchParams.set("max_id", maxId);
      if (sinceId) fetchUrl.searchParams.set("since_id", sinceId);
    }

    logger.info("Fetching actor outbox with pagination", {
      identifier,
      url: fetchUrl.toString(),
      options,
    });

    const readFromRest = async (): Promise<PaginatedCollection | undefined> => {
      const page = await fetchStatusesFromRest(actor, limit, fetchUrl);
      return page && { ...page, hasMore: !!page.nextCursor, collectionId: actor.outbox };
    };

    if (isRestCursor(fetchUrl)) {
      const page = await readFromRest();
      if (page) return page;
      throw new Error(`Could not fetch the next page of posts for ${identifier}`);
    }

    let collection: ActivityPubCollection;
    try {
      collection = await this.fetchWithRetry(
        fetchUrl.toString(),
        {
          headers: {
            Accept:
              'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
            "User-Agent": USER_AGENT,
          },
        },
        ActivityPubCollectionSchema,
      );
    } catch (error) {
      const page = isAccessDenied(error) ? await readFromRest() : undefined;
      if (!page) throw error;
      return page;
    }

    // Extract items from the collection
    const items = collection.orderedItems || collection.items || [];

    // Determine pagination cursors
    let nextCursor: string | undefined;
    if (items.length > 0) {
      // Items present — use the explicit `next` link only
      nextCursor = this.extractNextCursor(collection);
    } else if (!cursor) {
      // Root collection with no inline items — follow `first` to descend into the data page
      nextCursor = this.extractFirstPageCursor(collection);
    }
    // else: already on a CollectionPage that ran out — hasMore: false

    const prevCursor = this.extractPrevCursor(collection);

    return {
      items,
      totalItems: collection.totalItems,
      // Only "more" if there is a cursor to follow. A full page (`items.length
      // === limit`) with no `next`/`first` link is the end — reporting hasMore
      // without a cursor makes callers loop on the same page forever.
      hasMore: !!nextCursor,
      nextCursor,
      prevCursor,
      collectionId: collection.id,
    };
  }

  /**
   * Extract the "next page" cursor from a collection.
   *
   * Returns `collection.next` only. Does NOT fall back to `collection.first` —
   * that's a separate concept (initial descent into the data page), exposed via
   * extractFirstPageCursor.
   */
  private extractNextCursor(collection: ActivityPubCollection): string | undefined {
    return typeof collection.next === "string" ? collection.next : undefined;
  }

  /**
   * Extract the "first page" cursor from a root collection.
   *
   * When a root OrderedCollection has no inline items, callers follow this to
   * descend into the data page. Subsequent pagination uses `next` only.
   */
  private extractFirstPageCursor(collection: ActivityPubCollection): string | undefined {
    if (typeof collection.first === "string") {
      return collection.first;
    }
    if (typeof collection.first === "object" && collection.first !== null) {
      const firstObj = collection.first as unknown as Record<string, unknown>;
      if ("id" in firstObj && typeof firstObj.id === "string") {
        return firstObj.id;
      }
    }
    return undefined;
  }

  /**
   * Extract previous page cursor from collection.
   * Only honours `prev`. The old code fell through to `last`, which
   * jumped callers to the final page rather than one page backward.
   */
  private extractPrevCursor(collection: ActivityPubCollection): string | undefined {
    return typeof collection.prev === "string" ? collection.prev : undefined;
  }

  /**
   * Fetch actor's followers
   */
  async fetchActorFollowers(identifier: string, limit = 20): Promise<ActivityPubCollection> {
    const actor = await this.fetchRemoteActor(identifier);

    if (!actor.followers) {
      throw new Error(`Actor ${identifier} has no followers collection`);
    }

    logger.info("Fetching actor followers", {
      identifier,
      followers: actor.followers,
      limit,
    });

    const followersUrl = new URL(actor.followers);
    if (limit > 0) {
      followersUrl.searchParams.set("limit", limit.toString());
    }

    return await this.fetchWithRetry(
      followersUrl.toString(),
      {
        headers: {
          Accept:
            'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
          "User-Agent": USER_AGENT,
        },
      },
      ActivityPubCollectionSchema,
    );
  }

  /**
   * Fetch actor's following
   */
  async fetchActorFollowing(identifier: string, limit = 20): Promise<ActivityPubCollection> {
    const actor = await this.fetchRemoteActor(identifier);

    if (!actor.following) {
      throw new Error(`Actor ${identifier} has no following collection`);
    }

    logger.info("Fetching actor following", {
      identifier,
      following: actor.following,
      limit,
    });

    const followingUrl = new URL(actor.following);
    if (limit > 0) {
      followingUrl.searchParams.set("limit", limit.toString());
    }

    return await this.fetchWithRetry(
      followingUrl.toString(),
      {
        headers: {
          Accept:
            'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
          "User-Agent": USER_AGENT,
        },
      },
      ActivityPubCollectionSchema,
    );
  }

  /**
   * Fetch a specific ActivityPub object (post, note, etc.)
   */
  async fetchObject(objectUrl: string): Promise<ActivityPubObject> {
    logger.info("Fetching ActivityPub object", { url: objectUrl });

    return await this.fetchWithRetry(
      objectUrl,
      {
        headers: {
          Accept:
            'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
          "User-Agent": USER_AGENT,
        },
      },
      ActivityPubObjectSchema,
    );
  }

  /**
   * Get instance information (with LRU caching).
   *
   * @param domain - The instance domain to get information for
   * @returns The instance information
   */
  async getInstanceInfo(domain: string): Promise<InstanceInfo> {
    // Validate domain input
    const validDomain = DomainSchema.parse(domain);

    // Check cache first (LRU cache handles TTL internally)
    const cached = this.instanceCache.get(validDomain);
    if (cached) {
      logger.debug("Returning cached instance info", { domain: validDomain });
      return cached;
    }

    logger.info("Fetching instance info", { domain: validDomain });

    // Try multiple endpoints for instance information in parallel
    const endpoints = [
      `https://${validDomain}/api/v1/instance`, // Mastodon/Pleroma
      `https://${validDomain}/api/meta`, // Misskey
      `https://${validDomain}/nodeinfo/2.0`, // NodeInfo
    ];

    // NodeInfo names the actual software. The Mastodon-compatible endpoint can't:
    // Pixelfed, Akkoma, GoToSocial and others all answer it.
    const nodeInfo = getInstanceSoftware(validDomain);

    // Fetch from all endpoints in parallel
    const results = await Promise.allSettled(
      endpoints.map((endpoint) =>
        this.fetchWithTimeout(
          endpoint,
          {
            headers: {
              Accept: "application/json",
              "User-Agent": USER_AGENT,
            },
          },
          async (response) => {
            if (!response.ok) {
              throw new Error(`HTTP ${response.status}`);
            }
            const data = await readJsonWithLimit<Record<string, unknown>>(
              response,
              MAX_RESPONSE_SIZE,
            );
            return { endpoint, data };
          },
        ),
      ),
    );

    // Find the first successful result
    for (const result of results) {
      if (result.status === "fulfilled") {
        const { endpoint, data } = result.value;

        // Transform different API responses to our schema
        const instanceInfo = this.transformInstanceInfo(domain, data, endpoint);
        const detected = (await nodeInfo).software?.name;
        if (detected) instanceInfo.software = detected;
        const validatedInfo = InstanceInfoSchema.parse(instanceInfo);

        // Cache the result (LRU cache handles eviction and TTL)
        this.instanceCache.set(validDomain, validatedInfo);

        return validatedInfo;
      }
    }

    // Servers with neither API (Lemmy, PeerTube, WordPress, …) still publish NodeInfo.
    const { software, openRegistrations } = await nodeInfo;
    if (software) {
      const info: InstanceInfo = {
        domain,
        software: software.name,
        version: software.version,
        registrations: openRegistrations ?? undefined,
      };
      this.instanceCache.set(validDomain, info);
      return info;
    }

    throw new Error(`Failed to fetch instance information for ${domain}`);
  }

  /**
   * Resolve a {domain, statusId} pair to the status's canonical ActivityPub URI
   * via the Mastodon-compatible REST API (GET /api/v1/statuses/{id}).
   *
   * The old `/web/statuses/{id}` SPA route is NOT an ActivityPub endpoint — it
   * 302-redirects to an HTML page, so fetching it as AP timed out and retried.
   * Resolving the real `uri` (falling back to `url`) here makes the post-thread
   * resource work against the Mastodon-compatible instances it documents.
   *
   * @param domain - The instance domain (already validated by the caller)
   * @param statusId - The status id (already validated by the caller)
   * @returns The canonical ActivityPub URI for the status
   */
  async resolveStatusUri(domain: string, statusId: string): Promise<string> {
    const url = `https://${domain}/api/v1/statuses/${encodeURIComponent(statusId)}`;
    const status = await this.fetchWithRetry(
      url,
      {
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
      },
      StatusUriSchema,
    );
    const resolved = status.uri || status.url;
    if (!resolved) {
      throw new Error(
        `Status ${statusId} on ${domain} did not return a resolvable ActivityPub URI`,
      );
    }
    return resolved;
  }

  /**
   * Search for content on a specific instance
   */
  async searchInstance(
    domain: string,
    query: string,
    type: "accounts" | "statuses" | "hashtags" = "accounts",
  ): Promise<unknown> {
    // Validate domain input
    const validDomain = DomainSchema.parse(domain);
    logger.info("Searching instance", { domain: validDomain, query, type });

    // Route by detected software (Mastodon /api/v2/search vs Misskey's
    // users/notes/hashtags search), normalizing into one Mastodon-shaped result.
    const adapter = await resolveReadAdapter(validDomain);
    return adapter.searchInstance(validDomain, query, type);
  }

  /**
   * Fetch with retry logic, exponential backoff, and request deduplication.
   * Concurrent requests to the same URL will share a single in-flight request.
   *
   * @param url - The URL to fetch
   * @param options - Fetch options
   * @param schema - Zod schema to validate the response
   * @returns The validated response data
   */
  private async fetchWithRetry<T>(
    url: string,
    options: RequestInit,
    schema: z.ZodSchema<T>,
  ): Promise<T> {
    // Create a cache key from URL and relevant headers
    const cacheKey = this.buildRequestKey(url, options);

    // Check for in-flight request to the same URL
    const inFlight = this.inFlightRequests.get(cacheKey);
    if (inFlight) {
      logger.debug("Deduplicating request, reusing in-flight request", { url });
      return inFlight as Promise<T>;
    }

    // Create the actual request promise
    const requestPromise = this.executeWithRetry(url, options, schema);

    // Store in-flight request
    this.inFlightRequests.set(cacheKey, requestPromise);

    try {
      const result = await requestPromise;
      return result;
    } finally {
      // Clean up in-flight request
      this.inFlightRequests.delete(cacheKey);
    }
  }

  /**
   * Build a cache key for request deduplication.
   */
  private buildRequestKey(url: string, options: RequestInit): string {
    const method = options.method || "GET";
    return `${method}:${url}`;
  }

  /**
   * Process a successful response: validate and cache with ETag.
   */
  private async processResponse<T>(
    response: Response,
    url: string,
    schema: z.ZodSchema<T>,
  ): Promise<T> {
    const data = await readJsonWithLimit<unknown>(response, MAX_RESPONSE_SIZE);
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new InvalidResponseError(parsed.error.issues);
    const validated = parsed.data;

    // Cache response with ETag if present
    const etag = response.headers.get("ETag");
    if (etag) {
      this.etagCache.set(url, {
        data: validated,
        etag,
        cachedAt: Date.now(),
      });
    }

    return validated;
  }

  /**
   * Handle retry delay with logging. Honors a server-supplied Retry-After (ms),
   * clamped to maxRetryDelay so a hostile/huge value can't stall the client;
   * otherwise falls back to jittered exponential backoff.
   */
  private async handleRetryDelay(
    attempt: number,
    url: string,
    error: Error,
    retryAfterMs?: number,
  ): Promise<void> {
    const delay =
      retryAfterMs !== undefined
        ? Math.min(retryAfterMs, this.maxRetryDelay)
        : this.calculateBackoffDelay(attempt);
    logger.warn(`Attempt ${attempt} failed, retrying in ${Math.round(delay)}ms...`, {
      url,
      error: error.message,
      nextAttempt: attempt + 1,
      delay: Math.round(delay),
    });
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  /**
   * Throw a typed error for a non-2xx response: retryable statuses (429/408/5xx)
   * become a {@link RetryableHttpError} carrying any Retry-After delay; everything
   * else becomes a {@link NonRetryableHttpError} so the retry loop fails fast
   * instead of hammering a permanently-failing endpoint.
   */
  private throwForHttpStatus(response: Response): never {
    const message = `HTTP ${response.status}: ${response.statusText}`;
    if (isRetryableStatus(response.status)) {
      throw new RetryableHttpError(
        response.status,
        message,
        parseRetryAfter(response.headers.get("retry-after")),
      );
    }
    throw new NonRetryableHttpError(response.status, message);
  }

  /**
   * Execute fetch with retry logic, exponential backoff, and ETag support.
   */
  private async executeWithRetry<T>(
    url: string,
    options: RequestInit,
    schema: z.ZodSchema<T>,
  ): Promise<T> {
    let lastError: Error | null = null;

    // Check for cached response with ETag
    const cached = this.etagCache.get(url) as CachedResponse<T> | undefined;

    // Prepare headers with ETag if available
    const headers = new Headers(options.headers);
    if (cached?.etag) {
      headers.set("If-None-Match", cached.etag);
    }
    const fetchOptions = { ...options, headers };

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await this.fetchWithTimeout(url, fetchOptions, async (response) => {
          // Handle 304 Not Modified
          if (response.status === 304) {
            if (cached) {
              logger.debug("Using cached response (304 Not Modified)", { url });
              return cached.data;
            }
            // 304 with no cache entry — server insists it's unchanged but we have nothing.
            // Re-fetch once without If-None-Match.
            logger.debug("304 received but no cache entry; re-fetching", { url });
            const freshHeaders = new Headers(options.headers);
            freshHeaders.delete("If-None-Match");
            return await this.fetchWithTimeout(
              url,
              { ...options, headers: freshHeaders },
              async (freshResponse) => {
                if (freshResponse.status === 304) {
                  throw new Error(
                    `Server returned 304 on unconditional re-fetch for ${url}; server is misconfigured`,
                  );
                }
                if (!freshResponse.ok) {
                  this.throwForHttpStatus(freshResponse);
                }
                return await this.processResponse(freshResponse, url, schema);
              },
            );
          }

          if (!response.ok) {
            this.throwForHttpStatus(response);
          }

          return await this.processResponse(response, url, schema);
        });
      } catch (error) {
        // A definitively non-retryable HTTP status (404/401/403/410, …) or a body
        // of the wrong shape fails fast — asking again returns the same thing.
        if (error instanceof NonRetryableHttpError || error instanceof InvalidResponseError) {
          throw error;
        }

        lastError = error instanceof Error ? error : new Error(String(error));

        if (attempt < this.maxRetries) {
          const retryAfterMs = error instanceof RetryableHttpError ? error.retryAfterMs : undefined;
          await this.handleRetryDelay(attempt, url, lastError, retryAfterMs);
        }
      }
    }

    throw lastError ?? new Error("All retry attempts failed");
  }

  /**
   * Fetch with a timeout that spans the ENTIRE exchange — connection, headers,
   * AND the body read performed inside `consume`. Clearing the timer when only
   * the headers have arrived (the previous behavior) let a hostile instance send
   * headers promptly and then trickle the body forever, evading REQUEST_TIMEOUT
   * and pinning the tool call. Keeping the AbortController armed until `consume`
   * resolves makes readJsonWithLimit's body read subject to the same deadline.
   *
   * Includes SSRF protection (DNS-pinned, redirect-revalidated) and the operator
   * blocklist via pinnedFetch.
   *
   * @param url - The URL to fetch
   * @param options - Fetch options
   * @param consume - Reads/validates the response within the timeout window
   * @returns Whatever `consume` returns
   */
  private async fetchWithTimeout<T>(
    url: string,
    options: RequestInit,
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.requestTimeout);

    try {
      // pinnedFetch resolves + validates + pins the connection's IP and re-pins
      // every redirect hop (closes the DNS-rebinding TOCTOU). The onHop callback
      // applies the operator blocklist on the initial URL and each hop.
      const response = await pinnedFetch(
        url,
        { ...options, signal: controller.signal },
        INSTANCE_BLOCKING_ENABLED ? blocklistHop : undefined,
      );
      // Read the body under the same timeout: a stalled/trickled body aborts the
      // signal, which surfaces as an AbortError below.
      return await consume(response);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Request timed out: ${url}`);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Transforms Mastodon/Pleroma API response to our schema.
   */
  private transformMastodonInfo(
    base: Partial<InstanceInfo>,
    dataObj: Record<string, unknown>,
  ): Partial<InstanceInfo> {
    const version = typeof dataObj.version === "string" ? dataObj.version : undefined;
    return {
      ...base,
      software: version?.includes("Pleroma") ? "pleroma" : "mastodon",
      version,
      description: typeof dataObj.description === "string" ? dataObj.description : undefined,
      languages: Array.isArray(dataObj.languages) ? (dataObj.languages as string[]) : undefined,
      registrations: typeof dataObj.registrations === "boolean" ? dataObj.registrations : undefined,
      approval_required:
        typeof dataObj.approval_required === "boolean" ? dataObj.approval_required : undefined,
      contact_account:
        typeof dataObj.contact_account === "object"
          ? (dataObj.contact_account as {
              id: string;
              username: string;
              display_name?: string;
            })
          : undefined,
      stats:
        typeof dataObj.stats === "object"
          ? (dataObj.stats as {
              user_count?: number;
              status_count?: number;
              domain_count?: number;
            })
          : undefined,
    };
  }

  /**
   * Transforms Misskey API response to our schema.
   */
  private transformMisskeyInfo(
    base: Partial<InstanceInfo>,
    dataObj: Record<string, unknown>,
  ): Partial<InstanceInfo> {
    return {
      ...base,
      software: "misskey",
      version: typeof dataObj.version === "string" ? dataObj.version : undefined,
      description: typeof dataObj.description === "string" ? dataObj.description : undefined,
    };
  }

  /**
   * Transforms NodeInfo response to our schema.
   */
  private transformNodeInfo(
    base: Partial<InstanceInfo>,
    dataObj: Record<string, unknown>,
  ): Partial<InstanceInfo> {
    const software =
      typeof dataObj.software === "object" && dataObj.software !== null
        ? (dataObj.software as Record<string, unknown>)
        : {};
    const metadata =
      typeof dataObj.metadata === "object" && dataObj.metadata !== null
        ? (dataObj.metadata as Record<string, unknown>)
        : {};

    return {
      ...base,
      software: typeof software.name === "string" ? software.name : undefined,
      version: typeof software.version === "string" ? software.version : undefined,
      description:
        typeof metadata.nodeDescription === "string" ? metadata.nodeDescription : undefined,
    };
  }

  /**
   * Transform different instance API responses to our schema.
   *
   * @param domain - The instance domain
   * @param data - The raw API response data
   * @param endpoint - The endpoint that was called
   * @returns Partial instance info
   */
  private transformInstanceInfo(
    domain: string,
    data: unknown,
    endpoint: string,
  ): Partial<InstanceInfo> {
    const base: Partial<InstanceInfo> = { domain };

    // Type guard to ensure data is an object
    if (typeof data !== "object" || data === null) {
      return base;
    }

    const dataObj = data as Record<string, unknown>;

    if (endpoint.includes("/api/v1/instance")) {
      return this.transformMastodonInfo(base, dataObj);
    }

    if (endpoint.includes("/api/meta")) {
      return this.transformMisskeyInfo(base, dataObj);
    }

    if (endpoint.includes("/nodeinfo")) {
      return this.transformNodeInfo(base, dataObj);
    }

    return base;
  }

  /**
   * Fetch a post thread (the post and its replies)
   */
  async fetchPostThread(
    postUrl: string,
    options: { depth?: number; maxReplies?: number } = {},
  ): Promise<{
    post: ActivityPubObject;
    replies: ActivityPubObject[];
    ancestors: ActivityPubObject[];
    totalReplies: number;
  }> {
    const { depth = 2, maxReplies = 50 } = options;

    // Clamp caller-supplied values to the configured hard caps
    const effectiveDepth = Math.min(depth, THREAD_MAX_DEPTH);
    const effectiveMaxReplies = Math.min(maxReplies, THREAD_MAX_REPLIES);

    logger.info("Fetching post thread", {
      url: postUrl,
      depth: effectiveDepth,
      maxReplies: effectiveMaxReplies,
    });

    // Compute the origin of the root post once, used for cross-origin gating
    const rootOrigin = new URL(postUrl).origin;

    // Fetch the main post
    let post: ActivityPubObject;
    try {
      post = await this.fetchObject(postUrl);
    } catch (error) {
      const thread = isAccessDenied(error)
        ? await fetchThreadFromRest(postUrl, effectiveDepth, effectiveMaxReplies)
        : undefined;
      if (!thread) throw error;
      return thread;
    }

    const [ancestors, { replies, totalReplies }] = await Promise.all([
      this.fetchAncestors(post, rootOrigin),
      this.fetchReplies(post, rootOrigin, effectiveDepth, effectiveMaxReplies),
    ]);
    return { post, ancestors, replies, totalReplies };
  }

  /**
   * Whether a URL found in remote data may be fetched while reading a thread.
   *
   * The root post is attacker-controlled, so its `inReplyTo` chain, its replies
   * collection, and that collection's pages can all point at ANY host. With
   * THREAD_CROSS_ORIGIN_FETCH off (the default) only the root post's own origin
   * is contacted — otherwise reading a thread would beacon to an attacker-chosen
   * host and act as a fetch-amplification primitive.
   */
  private mayFetchInThread(url: string, rootOrigin: string): boolean {
    try {
      return new URL(url).origin === rootOrigin || THREAD_CROSS_ORIGIN_FETCH;
    } catch {
      return false; // unparseable
    }
  }

  /** Walk the `inReplyTo` chain, oldest post first. */
  private async fetchAncestors(
    post: ActivityPubObject,
    rootOrigin: string,
  ): Promise<ActivityPubObject[]> {
    const maxAncestors = 10;
    const ancestors: ActivityPubObject[] = [];
    let parentUrl = post.inReplyTo;
    while (
      parentUrl &&
      ancestors.length < maxAncestors &&
      this.mayFetchInThread(parentUrl, rootOrigin)
    ) {
      try {
        const ancestor = await this.fetchObject(parentUrl);
        ancestors.unshift(ancestor);
        parentUrl = ancestor.inReplyTo;
      } catch {
        break; // Stop if we can't fetch an ancestor
      }
    }
    return ancestors;
  }

  /**
   * List the entries of a replies collection. They can sit on the collection
   * itself or on its `first` page and the pages after it: Mastodon inlines a
   * first page with the author's own replies and keeps the rest behind `next`.
   */
  private async listReplies(
    repliesRef: NonNullable<ActivityPubObject["replies"]>,
    rootOrigin: string,
    maxReplies: number,
  ): Promise<{ items: unknown[]; totalItems: number }> {
    const items = new Map<string, unknown>();
    const visited = new Set<string>();
    let totalItems = 0;
    let ref: unknown = repliesRef;

    for (let page = 0; ref && page < MAX_REPLY_PAGES && items.size < maxReplies; page++) {
      let collection = ref as Partial<ActivityPubCollection>;
      const isEmbedded =
        typeof ref === "object" &&
        (collection.first || collection.next || collection.items || collection.orderedItems);
      if (!isEmbedded) {
        const url = typeof ref === "string" ? ref : collection.id;
        if (!url || visited.has(url) || !this.mayFetchInThread(url, rootOrigin)) break;
        visited.add(url);
        collection = await this.fetchWithRetry(
          url,
          {
            headers: {
              Accept:
                'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
              "User-Agent": USER_AGENT,
            },
          },
          ActivityPubCollectionSchema,
        );
      }
      if (typeof collection.totalItems === "number") totalItems = collection.totalItems;
      const entries = collection.orderedItems ?? collection.items;
      for (const item of Array.isArray(entries) ? entries : []) {
        const url = typeof item === "string" ? item : (item as { id?: unknown } | null)?.id;
        if (typeof url === "string" && !items.has(url)) items.set(url, item);
      }
      // A page may repeat the collection's `first`, so only `next` leads on from it.
      const isPage = collection.type?.endsWith("Page");
      ref = isPage ? collection.next : (collection.first ?? collection.next);
    }
    return { items: [...items.values()].slice(0, maxReplies), totalItems };
  }

  /** Resolve one entry of a replies collection, or undefined if it can't be read. */
  private async resolveReply(
    item: unknown,
    rootOrigin: string,
  ): Promise<ActivityPubObject | undefined> {
    const url = typeof item === "string" ? item : (item as { id: string }).id;
    if (!URL.canParse(url)) return undefined;
    if (!this.mayFetchInThread(url, rootOrigin)) {
      // Return a stub instead of fetching cross-origin content
      return {
        id: url,
        type: "Note",
        crossOrigin: true,
        fetched: false,
      } as unknown as ActivityPubObject;
    }
    if (typeof item !== "string") return ActivityPubObjectSchema.safeParse(item).data;
    try {
      return await this.fetchObject(url);
    } catch {
      return undefined; // Skip replies we can't fetch
    }
  }

  /** Fetch a post's replies and, while `depth` allows, the replies to those. */
  private async fetchReplies(
    post: ActivityPubObject,
    rootOrigin: string,
    depth: number,
    maxReplies: number,
  ): Promise<{ replies: ActivityPubObject[]; totalReplies: number }> {
    if (!post.replies) return { replies: [], totalReplies: 0 };

    let listed: { items: unknown[]; totalItems: number };
    try {
      listed = await this.listReplies(post.replies, rootOrigin, maxReplies);
    } catch (error) {
      logger.warn("Failed to fetch replies", { url: post.id, error: getErrorMessage(error) });
      return { replies: [], totalReplies: 0 };
    }

    const replies: ActivityPubObject[] = [];
    for (let i = 0; i < listed.items.length; i += REPLY_CONCURRENCY) {
      const batch = listed.items.slice(i, i + REPLY_CONCURRENCY);
      const resolved = await Promise.all(batch.map((item) => this.resolveReply(item, rootOrigin)));
      replies.push(...resolved.filter((reply) => reply !== undefined));
    }

    if (depth > 1) {
      const parents = replies.filter((r) => r.replies && this.mayFetchInThread(r.id, rootOrigin));
      for (let i = 0; i < parents.length && replies.length < maxReplies; i += REPLY_CONCURRENCY) {
        const budget = Math.min(10, maxReplies - replies.length);
        const nested = await Promise.all(
          parents
            .slice(i, i + REPLY_CONCURRENCY)
            .map((parent) => this.fetchReplies(parent, rootOrigin, depth - 1, budget)),
        );
        const known = new Set(replies.map((reply) => reply.id));
        for (const reply of nested.flatMap((n) => n.replies)) {
          if (!known.has(reply.id)) replies.push(reply);
          known.add(reply.id);
        }
      }
    }

    const kept = replies.slice(0, maxReplies);
    return { replies: kept, totalReplies: Math.max(listed.totalItems, kept.length) };
  }

  /**
   * Fetch trending hashtags from an instance
   */
  async fetchTrendingHashtags(
    domain: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<{ hashtags: NormalizedHashtag[] }> {
    const validDomain = DomainSchema.parse(domain);
    const { limit = 20, offset = 0 } = options;

    logger.info("Fetching trending hashtags", { domain: validDomain, limit, offset });

    try {
      const adapter = await resolveReadAdapter(validDomain);
      return await adapter.fetchTrendingHashtags(validDomain, { limit, offset });
    } catch (error) {
      logger.error("Failed to fetch trending hashtags", {
        domain: validDomain,
        error: getErrorMessage(error),
      });
      throw new Error(`Failed to fetch trending hashtags: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Fetch trending posts/statuses from an instance
   */
  async fetchTrendingPosts(
    domain: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<{ posts: NormalizedPost[] }> {
    const validDomain = DomainSchema.parse(domain);
    const { limit = 20, offset = 0 } = options;

    logger.info("Fetching trending posts", { domain: validDomain, limit, offset });

    try {
      const adapter = await resolveReadAdapter(validDomain);
      return await adapter.fetchTrendingPosts(validDomain, { limit, offset });
    } catch (error) {
      logger.error("Failed to fetch trending posts", {
        domain: validDomain,
        error: getErrorMessage(error),
      });
      throw new Error(`Failed to fetch trending posts: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Fetch local timeline from an instance
   */
  async fetchLocalTimeline(
    domain: string,
    options: { limit?: number; maxId?: string; sinceId?: string; minId?: string } = {},
  ): Promise<PublicTimelineResult> {
    const validDomain = DomainSchema.parse(domain);
    logger.info("Fetching local timeline", { domain: validDomain, limit: options.limit ?? 20 });

    try {
      const adapter = await resolveReadAdapter(validDomain);
      return await adapter.fetchPublicTimeline(validDomain, "local", options);
    } catch (error) {
      logger.error("Failed to fetch local timeline", {
        domain: validDomain,
        error: getErrorMessage(error),
      });
      throw new Error(`Failed to fetch local timeline: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Fetch federated timeline from an instance
   */
  async fetchFederatedTimeline(
    domain: string,
    options: { limit?: number; maxId?: string; sinceId?: string; minId?: string } = {},
  ): Promise<PublicTimelineResult> {
    const validDomain = DomainSchema.parse(domain);
    logger.info("Fetching federated timeline", { domain: validDomain, limit: options.limit ?? 20 });

    try {
      const adapter = await resolveReadAdapter(validDomain);
      return await adapter.fetchPublicTimeline(validDomain, "federated", options);
    } catch (error) {
      logger.error("Failed to fetch federated timeline", {
        domain: validDomain,
        error: getErrorMessage(error),
      });
      throw new Error(`Failed to fetch federated timeline: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Batch fetch multiple actors
   */
  async batchFetchActors(
    identifiers: string[],
    options: { concurrency?: number; continueOnError?: boolean } = {},
  ): Promise<{
    results: Array<{ identifier: string; actor?: ActivityPubActor; error?: string }>;
    successful: number;
    failed: number;
  }> {
    const { concurrency = 5, continueOnError = true } = options;

    logger.info("Batch fetching actors", { count: identifiers.length, concurrency });

    const results: Array<{ identifier: string; actor?: ActivityPubActor; error?: string }> = [];
    let successful = 0;
    let failed = 0;

    // Process in batches for controlled concurrency
    for (let i = 0; i < identifiers.length; i += concurrency) {
      const batch = identifiers.slice(i, i + concurrency);

      const batchResults = await Promise.allSettled(
        batch.map(async (identifier) => {
          const actor = await this.fetchRemoteActor(identifier);
          return { identifier, actor };
        }),
      );

      for (const result of batchResults) {
        if (result.status === "fulfilled") {
          results.push(result.value);
          successful++;
        } else {
          const identifier = batch[batchResults.indexOf(result)];
          results.push({
            identifier,
            error: getErrorMessage(result.reason),
          });
          failed++;

          if (!continueOnError) {
            throw new Error(
              `Failed to fetch actor ${identifier}: ${getErrorMessage(result.reason)}`,
            );
          }
        }
      }
    }

    return { results, successful, failed };
  }

  /**
   * Batch fetch multiple posts by URL
   */
  async batchFetchPosts(
    postUrls: string[],
    options: { concurrency?: number; continueOnError?: boolean } = {},
  ): Promise<{
    results: Array<{ url: string; post?: ActivityPubObject; error?: string }>;
    successful: number;
    failed: number;
  }> {
    const { concurrency = 5, continueOnError = true } = options;

    logger.info("Batch fetching posts", { count: postUrls.length, concurrency });

    const results: Array<{ url: string; post?: ActivityPubObject; error?: string }> = [];
    let successful = 0;
    let failed = 0;

    // Process in batches for controlled concurrency
    for (let i = 0; i < postUrls.length; i += concurrency) {
      const batch = postUrls.slice(i, i + concurrency);

      const batchResults = await Promise.allSettled(
        batch.map(async (url) => {
          const post = await this.fetchObject(url);
          return { url, post };
        }),
      );

      for (const result of batchResults) {
        if (result.status === "fulfilled") {
          results.push(result.value);
          successful++;
        } else {
          const url = batch[batchResults.indexOf(result)];
          results.push({
            url,
            error: getErrorMessage(result.reason),
          });
          failed++;

          if (!continueOnError) {
            throw new Error(`Failed to fetch post ${url}: ${getErrorMessage(result.reason)}`);
          }
        }
      }
    }

    return { results, successful, failed };
  }

  /**
   * Convert a web URL to an ActivityPub URI
   * Supports Mastodon, Pleroma, and other common formats
   */
  async convertWebUrlToActivityPub(webUrl: string): Promise<{
    activityPubUri: string;
    type: "post" | "actor" | "unknown";
    domain: string;
  }> {
    const parsedUrl = new URL(webUrl);
    const domain = parsedUrl.hostname;

    logger.info("Converting web URL to ActivityPub URI", { webUrl });

    // Try to detect URL patterns
    const pathParts = parsedUrl.pathname.split("/").filter(Boolean);

    // Mastodon post URL pattern: /@username/12345
    const mastodonPostMatch = parsedUrl.pathname.match(/^\/@([^/]+)\/(\d+)$/);
    if (mastodonPostMatch) {
      const [, , postId] = mastodonPostMatch;
      const activityPubUri = `https://${domain}/users/${mastodonPostMatch[1]}/statuses/${postId}`;

      // Verify the URI exists
      try {
        await this.fetchObject(activityPubUri);
        return { activityPubUri, type: "post", domain };
      } catch {
        // Try alternative format
        const altUri = `https://${domain}/statuses/${postId}`;
        try {
          await this.fetchObject(altUri);
          return { activityPubUri: altUri, type: "post", domain };
        } catch {
          // Return the original guess
          return { activityPubUri, type: "post", domain };
        }
      }
    }

    // Mastodon/Pleroma actor URL pattern: /@username
    const actorMatch = parsedUrl.pathname.match(/^\/@([^/]+)\/?$/);
    if (actorMatch) {
      const [, username] = actorMatch;
      const activityPubUri = `https://${domain}/users/${username}`;

      try {
        await this.fetchRemoteActor(`${username}@${domain}`);
        return { activityPubUri, type: "actor", domain };
      } catch {
        return { activityPubUri, type: "actor", domain };
      }
    }

    // Generic ActivityPub URL (already in ActivityPub format)
    if (
      parsedUrl.pathname.includes("/users/") ||
      parsedUrl.pathname.includes("/statuses/") ||
      parsedUrl.pathname.includes("/objects/")
    ) {
      const isPost =
        parsedUrl.pathname.includes("/statuses/") ||
        parsedUrl.pathname.includes("/objects/") ||
        (parsedUrl.pathname.includes("/posts/") && pathParts.length > 2);

      return {
        activityPubUri: webUrl,
        type: isPost ? "post" : "actor",
        domain,
      };
    }

    // Try fetching the URL directly with ActivityPub headers
    try {
      const resolved = await this.fetchWithTimeout(
        webUrl,
        {
          headers: {
            Accept:
              'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
            "User-Agent": USER_AGENT,
          },
        },
        async (response) => {
          if (!response.ok) return undefined;
          const data = await readJsonWithLimit<{ id?: string; type?: string }>(
            response,
            MAX_RESPONSE_SIZE,
          );
          if (data.id) {
            const type: "actor" | "post" = data.type?.toLowerCase().includes("person")
              ? "actor"
              : "post";
            return { activityPubUri: data.id, type, domain };
          }
          return undefined;
        },
      );
      if (resolved) return resolved;
    } catch {
      // Fall through to unknown
    }

    return { activityPubUri: webUrl, type: "unknown", domain };
  }

  /**
   * Convert an ActivityPub URI to a web URL
   */
  convertActivityPubToWebUrl(activityPubUri: string): {
    webUrl: string;
    type: "post" | "actor" | "unknown";
    domain: string;
  } {
    const parsedUrl = new URL(activityPubUri);
    const domain = parsedUrl.hostname;

    // Mastodon/Pleroma user URL pattern: /users/username
    const userMatch = parsedUrl.pathname.match(/^\/users\/([^/]+)\/?$/);
    if (userMatch) {
      const [, username] = userMatch;
      return {
        webUrl: `https://${domain}/@${username}`,
        type: "actor",
        domain,
      };
    }

    // Mastodon status URL pattern: /users/username/statuses/12345
    const statusMatch = parsedUrl.pathname.match(/^\/users\/([^/]+)\/statuses\/(\d+)$/);
    if (statusMatch) {
      const [, username, statusId] = statusMatch;
      return {
        webUrl: `https://${domain}/@${username}/${statusId}`,
        type: "post",
        domain,
      };
    }

    // Pleroma/Akkoma object URL pattern: /objects/uuid
    const objectMatch = parsedUrl.pathname.match(/^\/objects\/([^/]+)$/);
    if (objectMatch) {
      return {
        webUrl: `https://${domain}/notice/${objectMatch[1]}`,
        type: "post",
        domain,
      };
    }

    // Return the original URL if no pattern matches
    return { webUrl: activityPubUri, type: "unknown", domain };
  }
}

// Export singleton instance
export const remoteClient = new RemoteActivityPubClient();
