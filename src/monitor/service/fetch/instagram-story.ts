/**
 * Instagram stories: list API + hydrate (no DB / seen state).
 */
import { ApiUsageEndpoint, recordApiUsage } from "../../../apiUsage";
import { fetchRapidApi } from "../../../utils/rapidApi";
import { requireSecret } from "../../../secrets";
import type { AnySnsMetadata, PostData } from "../../../platforms/base";
import logger from "../../../logger";
import { parseJsonPreservingBigIntKeys } from "../../../utils/http";
import { tryWithFallbacks } from "../../../utils/fallback";
import { resolveInstagramUserId } from "../../../utils/instagramBestExperience";
import { fetchStoriesViaScraperApi2 } from "../../../utils/instagramScraperApi2";
import { isDevMode, loadMockJson } from "../../runtime";
import type { DownloadFilesFromUrls } from "../fetch";

const log = logger.child({ module: "monitor/fetch/instagram-story" });

/**
 * Flatten RapidAPI stories JSON into raw story items.
 */
function flattenInstagramStoryItems(json: any): any[] {
  const resultItems: any[] = Array.isArray(json)
    ? json
    : Array.isArray(json?.result)
      ? json.result
      : [];
  const nestedItems: any[] = resultItems.flatMap((entry: any) => {
    if (Array.isArray(entry?.items)) return entry.items;
    if (Array.isArray(entry?.stories)) return entry.stories;
    if (Array.isArray(entry?.result)) return entry.result;
    return [];
  });
  return nestedItems.length > 0 ? nestedItems : resultItems;
}

async function listInstagramStoryItems(igUsername: string, userId?: string): Promise<any[]> {
  if (isDevMode()) {
    const mock = loadMockJson<any>("instagram-stories.json");
    return flattenInstagramStoryItems(mock);
  }

  return tryWithFallbacks([
    {
      name: "instagram-best-experience /stories",
      fn: () => listInstagramStoryItemsViaBestExperience(igUsername, userId),
    },
    {
      name: "instagram-scraper-api2 /stories",
      fn: () => fetchStoriesViaScraperApi2(igUsername, requireSecret("RAPID_API_KEY")),
    },
  ]);
}

async function listInstagramStoryItemsViaBestExperience(
  igUsername: string,
  userId?: string,
): Promise<any[]> {
  const resolvedUserId = userId ?? await resolveInstagramUserId(igUsername, requireSecret("RAPID_API_KEY"));

  const req = new Request(
    `https://instagram-best-experience.p.rapidapi.com/stories?user_id=${resolvedUserId}`,
    {
      method: "GET",
      headers: {
        "x-rapidapi-host": "instagram-best-experience.p.rapidapi.com",
        "x-rapidapi-key": requireSecret("RAPID_API_KEY"),
      },
    },
  );

  const res = await fetchRapidApi(req);
  recordApiUsage(ApiUsageEndpoint.RAPIDAPI_IG_BEST_EXPERIENCE_STORIES);
  if (!res.ok) {
    throw new Error(`Failed to fetch instagram stories (${res.status})`);
  }

  const json = parseJsonPreservingBigIntKeys(await res.text(), ["pk", "id"]);
  return flattenInstagramStoryItems(json);
}

function getStoryPostId(igUsername: string, item: any, index: number): string {
  if (!item?.id && !item?.pk) {
    log.warn(
      { igUsername, index },
      "instagram-story: using non-deterministic index-based fallback story ID — deduplication may be unreliable if API response order changes",
    );
  }
  const storyId = String(item?.id ?? item?.pk ?? `story-${igUsername}-${index}`);
  return `ig-story:${igUsername}:${storyId}`;
}

async function hydrateInstagramStoryItem(
  igUsername: string,
  item: any,
  index: number,
  downloadFilesFromUrls: DownloadFilesFromUrls,
): Promise<PostData<AnySnsMetadata> | null> {
  const candidateUrls: string[] = Array.isArray(item?.candidates)
    ? item.candidates
      .map((c: any) => c?.url)
      .filter((u: unknown): u is string => typeof u === "string" && u.length > 0)
    : [];

  const imageVersionCandidateUrls: string[] = Array.isArray(item?.image_versions2?.candidates)
    ? item.image_versions2.candidates
      .map((c: any) => c?.url)
      .filter((u: unknown): u is string => typeof u === "string" && u.length > 0)
    : [];

  const videoUrls: string[] = Array.isArray(item?.video_versions)
    ? item.video_versions
      .map((v: any) => v?.url)
      .filter((u: unknown): u is string => typeof u === "string" && u.length > 0)
    : [];

  const mediaUrls = [...videoUrls, ...candidateUrls, ...imageVersionCandidateUrls];
  if (mediaUrls.length === 0) return null;

  const postID = getStoryPostId(igUsername, item, index);

  const files = await downloadFilesFromUrls([mediaUrls[0]]);

  return {
    postLink: {
      url: `https://www.instagram.com/${igUsername}/`,
      metadata: { platform: "instagram-story" as const },
    },
    username: igUsername,
    postID,
    originalText: "",
    timestamp: item?.taken_at ? new Date(Number(item.taken_at) * 1000) : undefined,
    files,
  };
}

async function fetchInstagramStoriesViaRapidApi(
  igUsername: string,
  downloadFilesFromUrls: DownloadFilesFromUrls,
  options?: {
    isPostSeen?: (id: string) => boolean;
    markPostSeen?: (id: string) => void;
    storiesMarkSeenOnly?: boolean;
    storiesLimit?: number;
  },
  userId?: string,
): Promise<PostData<AnySnsMetadata>[]> {
  const items = await listInstagramStoryItems(igUsername, userId);
  const { isPostSeen: isSeen, markPostSeen: markSeen, storiesMarkSeenOnly, storiesLimit } = options ?? {};
  const limit = storiesLimit ?? Infinity;

  if (storiesMarkSeenOnly) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const postID = getStoryPostId(igUsername, item, i);
      if (isSeen?.(postID)) continue;
      markSeen?.(postID);
    }
    return [];
  }

  const out: PostData<AnySnsMetadata>[] = [];
  for (let i = 0; i < items.length; i++) {
    if (out.length >= limit) break;

    const item = items[i];
    const postID = getStoryPostId(igUsername, item, i);

    if (isSeen?.(postID)) {
      continue;
    }

    const p = await hydrateInstagramStoryItem(igUsername, item, i, downloadFilesFromUrls);
    // Mark seen regardless of hydration success so a story with no extractable
    // media URL doesn't get re-fetched on every poll until it expires.
    markSeen?.(postID);
    if (p) {
      out.push(p);
    } else {
      log.warn({ postID, igUsername }, "Story hydration returned null; marking seen to avoid infinite retry");
    }
  }

  return out;
}

export async function fetchInstagramStories(
  igUsername: string,
  downloadFilesFromUrls: DownloadFilesFromUrls,
  options?: {
    isPostSeen?: (id: string) => boolean;
    markPostSeen?: (id: string) => void;
    storiesMarkSeenOnly?: boolean;
    storiesLimit?: number;
  },
  userId?: string,
): Promise<PostData<AnySnsMetadata>[]> {
  return fetchInstagramStoriesViaRapidApi(igUsername, downloadFilesFromUrls, options, userId);
}
