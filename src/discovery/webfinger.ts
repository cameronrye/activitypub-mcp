import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { fetchActorFromRest } from "../activitypub/mastodon-rest.js";
import {
  CACHE_MAX_SIZE,
  CACHE_TTL,
  MAX_RESPONSE_SIZE,
  REQUEST_TIMEOUT,
  USER_AGENT,
} from "../config.js";
import { getErrorMessage } from "../utils/errors.js";
import { blocklistHop, pinnedFetch, readJsonWithLimit } from "../utils/fetch-helpers.js";
import { LRUCache } from "../utils/lru-cache.js";
import { as2Context, as2Image, as2Iri, lenient } from "../validation/as2.js";
import { ActorIdentifierSchema } from "../validation/schemas.js";

const logger = getLogger(["activitypub-mcp", "webfinger"]);

// WebFinger response schema. Only `rel` and `href` are used; the rest is
// tolerated, because servers send nulls there (Lemmy: `"template": null`).
const WebFingerResponseSchema = z.object({
  subject: z.string(),
  aliases: lenient(z.array(z.string())),
  // RFC 7033 §4.4.5: property values are string | null.
  properties: lenient(z.record(z.string(), z.union([z.string(), z.null()]))),
  links: z.array(
    z.object({
      rel: z.string(),
      type: lenient(z.string()),
      href: lenient(z.string()),
      template: lenient(z.string()),
      titles: lenient(z.record(z.string(), z.string())),
      properties: lenient(z.record(z.string(), z.union([z.string(), z.null()]))),
    }),
  ),
});

export type WebFingerResponse = z.infer<typeof WebFingerResponseSchema>;

// ActivityPub actor schema
const ActivityPubActorSchema = z.object({
  "@context": as2Context,
  id: z.string(),
  type: z.string(),
  preferredUsername: lenient(z.string()),
  name: lenient(z.string()),
  summary: lenient(z.string()),
  url: as2Iri,
  icon: as2Image,
  image: as2Image,
  inbox: z.string(),
  outbox: z.string(),
  followers: as2Iri,
  following: as2Iri,
  liked: as2Iri,
  publicKey: lenient(
    z.object({
      id: z.string(),
      owner: z.string(),
      publicKeyPem: z.string(),
    }),
  ),
  endpoints: lenient(
    z.object({
      sharedInbox: lenient(z.string()),
    }),
  ),
});

export type ActivityPubActor = z.infer<typeof ActivityPubActorSchema>;

/** The server answered an unsigned actor fetch with 401 or 403. */
class ActorAccessDeniedError extends Error {}

/**
 * WebFinger client for discovering ActivityPub actors across the fediverse
 * Uses LRU caching with TTL to prevent unbounded memory growth.
 */
export class WebFingerClient {
  private readonly cache: LRUCache<string, WebFingerResponse>;
  private readonly actorCache: LRUCache<string, ActivityPubActor>;
  private readonly requestTimeout = REQUEST_TIMEOUT;

  constructor() {
    this.cache = new LRUCache<string, WebFingerResponse>({
      maxSize: CACHE_MAX_SIZE,
      ttl: CACHE_TTL,
    });
    this.actorCache = new LRUCache<string, ActivityPubActor>({
      maxSize: CACHE_MAX_SIZE,
      ttl: CACHE_TTL,
    });
  }

  /**
   * Discover an ActivityPub actor using WebFinger
   * @param identifier - Actor identifier (e.g., "user@domain.com" or "@user@domain.com")
   * @returns Promise<ActivityPubActor>
   */
  async discoverActor(identifier: string): Promise<ActivityPubActor> {
    const normalizedIdentifier = this.normalizeIdentifier(identifier);

    // Check actor cache first (LRU cache handles TTL internally)
    const cachedActor = this.actorCache.get(normalizedIdentifier);
    if (cachedActor) {
      logger.debug("Returning cached actor", {
        identifier: normalizedIdentifier,
      });
      return cachedActor;
    }

    // Perform WebFinger discovery
    const webfingerResponse = await this.performWebFingerLookup(normalizedIdentifier);

    // Extract ActivityPub actor URL
    const actorUrl = this.extractActivityPubUrl(webfingerResponse);
    if (!actorUrl) {
      throw new Error(`No ActivityPub actor URL found for ${normalizedIdentifier}`);
    }

    await this.verifyActorHost(normalizedIdentifier, actorUrl);

    // Fetch the actor
    const actor = await this.fetchActorOrRestFallback(actorUrl, normalizedIdentifier);

    // Cache the result (LRU cache handles eviction and TTL)
    this.actorCache.set(normalizedIdentifier, actor);

    return actor;
  }

  /**
   * Guard against WebFinger spoofing. Any domain can point a handle at any
   * profile: evil.social could name https://mastodon.social/users/admin, and the
   * model would see that profile as admin@evil.social.
   *
   * A profile on the handle's own origin is fine. A profile elsewhere is common
   * too (@jon@vivaldi.net lives on social.vivaldi.net), but only that host can
   * vouch for it: its own WebFinger must give this exact handle as the account's
   * name and this exact URL as its profile.
   */
  private async verifyActorHost(identifier: string, actorUrl: string): Promise<void> {
    const [username, domain = ""] = identifier.split("@");
    let actor: URL;
    try {
      actor = new URL(actorUrl);
    } catch {
      throw new Error(`WebFinger returned malformed actor URL: ${actorUrl}`);
    }
    if (actor.origin === `https://${domain.toLowerCase()}`) return;

    if (actor.protocol === "https:") {
      let answer: WebFingerResponse;
      try {
        answer = await this.performWebFingerLookup(`${username}@${actor.host}`);
      } catch (error) {
        throw new Error(
          `Could not confirm with ${actor.host} that ${identifier} is its account: ` +
            getErrorMessage(error),
        );
      }
      const isConfirmed =
        answer.subject.toLowerCase() === `acct:${identifier}`.toLowerCase() &&
        this.extractActivityPubUrl(answer) === actorUrl;
      if (isConfirmed) return;
    }

    throw new Error(
      `WebFinger spoofing detected: ${identifier} resolved to ${actor.origin}, ` +
        "which does not confirm that handle",
    );
  }

  /**
   * Perform WebFinger lookup
   */
  private async performWebFingerLookup(identifier: string): Promise<WebFingerResponse> {
    // Check cache first (LRU cache handles TTL internally)
    const cached = this.cache.get(identifier);
    if (cached) {
      logger.debug("Returning cached WebFinger response", { identifier });
      return cached;
    }

    const [username, domain] = identifier.replace(/^@/, "").split("@");
    if (!username || !domain) {
      throw new Error(`Invalid identifier format: ${identifier}`);
    }

    const webfingerUrl = `https://${domain}/.well-known/webfinger?resource=acct:${username}@${domain}`;

    logger.info("Performing WebFinger lookup", {
      identifier,
      url: webfingerUrl,
    });

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.requestTimeout);

      // pinnedFetch resolves + validates + pins the connection's IP and re-pins
      // every redirect hop (closes the DNS-rebinding TOCTOU). The onHop callback
      // applies the operator blocklist on the initial URL and each redirect hop.
      const response = await pinnedFetch(
        webfingerUrl,
        {
          method: "GET",
          headers: {
            Accept: "application/jrd+json, application/json",
            "User-Agent": USER_AGENT,
          },
          signal: controller.signal,
        },
        blocklistHop,
      );

      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error(`WebFinger lookup failed: ${response.status} ${response.statusText}`);
      }

      const data = await readJsonWithLimit(response, MAX_RESPONSE_SIZE);
      const webfingerResponse = WebFingerResponseSchema.parse(data);

      // Cache the result (LRU cache handles eviction and TTL)
      this.cache.set(identifier, webfingerResponse);

      return webfingerResponse;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`WebFinger lookup timed out for ${identifier}`);
      }
      throw error;
    }
  }

  /**
   * Extract ActivityPub actor URL from WebFinger response
   */
  private extractActivityPubUrl(webfingerResponse: WebFingerResponse): string | null {
    const activityPubLink = webfingerResponse.links.find(
      (link) =>
        link.rel === "self" &&
        (link.type === "application/activity+json" ||
          link.type === 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"'),
    );

    return activityPubLink?.href || null;
  }

  /**
   * Fetch the actor document, or build it from the public REST API when the
   * server only answers signed requests (the default since Mastodon 5).
   */
  private async fetchActorOrRestFallback(
    actorUrl: string,
    identifier: string,
  ): Promise<ActivityPubActor> {
    try {
      return await this.fetchActor(actorUrl);
    } catch (error) {
      if (!(error instanceof ActorAccessDeniedError)) throw error;
      const [username] = identifier.split("@");
      const actor = username ? await fetchActorFromRest(actorUrl, username) : undefined;
      if (!actor) throw error;
      logger.debug("Built actor from the REST API", { identifier });
      return actor;
    }
  }

  /**
   * Fetch ActivityPub actor from URL
   */
  private async fetchActor(actorUrl: string): Promise<ActivityPubActor> {
    // Surface a friendly error for a malformed actor URL before we attempt to
    // resolve/pin it (resolveAndPin would otherwise throw a raw TypeError).
    try {
      new URL(actorUrl);
    } catch (e) {
      if (e instanceof TypeError) {
        throw new Error(`Malformed actor URL: ${actorUrl}`);
      }
      throw e;
    }

    logger.info("Fetching ActivityPub actor", { url: actorUrl });

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.requestTimeout);

      // pinnedFetch resolves + validates + pins the connection's IP and re-pins
      // every redirect hop (closes the DNS-rebinding TOCTOU). The onHop callback
      // applies the operator blocklist on the initial URL and each redirect hop.
      const response = await pinnedFetch(
        actorUrl,
        {
          method: "GET",
          headers: {
            Accept:
              'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
            "User-Agent": USER_AGENT,
          },
          signal: controller.signal,
        },
        blocklistHop,
      );

      clearTimeout(timeoutId);

      if (response.status === 401 || response.status === 403) {
        throw new ActorAccessDeniedError(
          `Failed to fetch actor: ${response.status} ${response.statusText} ` +
            "(this server only answers signed requests, and its public API is closed too)",
        );
      }
      if (!response.ok) {
        throw new Error(`Failed to fetch actor: ${response.status} ${response.statusText}`);
      }

      const data = await readJsonWithLimit(response, MAX_RESPONSE_SIZE);
      return ActivityPubActorSchema.parse(data);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Actor fetch timed out for ${actorUrl}`);
      }
      throw error;
    }
  }

  /**
   * Normalize identifier format
   */
  private normalizeIdentifier(identifier: string): string {
    // Validate and normalize the identifier
    const validIdentifier = ActorIdentifierSchema.parse(identifier);

    // Remove leading @ if present
    const normalized = validIdentifier.replace(/^@/, "");

    return normalized;
  }

  /**
   * Clear all caches
   */
  clearCache(): void {
    this.cache.clear();
    this.actorCache.clear();
    logger.info("WebFinger cache cleared");
  }

  /**
   * Get cache statistics
   */
  getCacheStats(): { webfingerEntries: number; actorEntries: number } {
    return {
      webfingerEntries: this.cache.size,
      actorEntries: this.actorCache.size,
    };
  }
}

// Export singleton instance
export const webfingerClient = new WebFingerClient();
