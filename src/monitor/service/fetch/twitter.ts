/**
 * Twitter/X timeline: fetch JSON + hydrate tweet rows (no DB / seen state).
 */
import { ApiUsageEndpoint, recordApiUsage } from "../../../apiUsage";
import { fetchRapidApi } from "../../../utils/rapidApi";
import { requireSecret } from "../../../secrets";
import type { AnySnsMetadata, PostData } from "../../../platforms/base";
import { isDevMode, loadMockJson } from "../../runtime";
import { selectUnseenSlice, type DownloadFilesFromUrls } from "../fetch";

function processTwitterText(item: any): string {
  let text = String(item?.text ?? "");

  const urls: any[] = item?.entities?.urls ?? [];
  for (const urlObj of urls) {
    if (urlObj?.url && urlObj?.expanded_url) {
      text = text.replace(urlObj.url, urlObj.expanded_url);
    }
  }

  text = text.replace(/https:\/\/t\.co\/\S+/g, "").trimEnd();

  return text;
}

async function fetchTwitterTimelineJson(handle: string): Promise<any> {
  if (isDevMode()) {
    return loadMockJson<any>("twitter-feed.json");
  }

  const req = new Request(
    `https://twitter-api45.p.rapidapi.com/timeline.php?screenname=${encodeURIComponent(handle)}`,
    {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "x-rapidapi-host": "twitter-api45.p.rapidapi.com",
        "x-rapidapi-key": requireSecret("RAPID_API_KEY"),
      },
    },
  );

  const res = await fetchRapidApi(req);
  recordApiUsage(ApiUsageEndpoint.RAPIDAPI_TWITTER45_TIMELINE);
  if (!res.ok) {
    throw new Error(`Failed to fetch twitter feed (${res.status})`);
  }

  return res.json();
}

async function hydrateTwitterTimelineItem(
  item: any,
  downloadFilesFromUrls: DownloadFilesFromUrls,
): Promise<PostData<AnySnsMetadata> | null> {
  const postId = String(item?.tweet_id ?? "");
  const username = String(item?.author?.screen_name ?? "unknown");
  const postUrl = postId ? `https://x.com/${username}/status/${postId}` : "";

  if (!postId || !postUrl) return null;

  const rawMedia = item?.media ?? {};
  const mediaUrls: string[] = [];

  if (Array.isArray(rawMedia.photo)) {
    for (const photo of rawMedia.photo) {
      const url = photo?.media_url_https ?? photo?.url;
      if (url) mediaUrls.push(url);
    }
  }

  if (Array.isArray(rawMedia.video)) {
    for (const video of rawMedia.video) {
      const variants: any[] = video?.variants ?? [];
      const mp4Variants = variants.filter(
        (v) => v.content_type === "video/mp4" && v.bitrate != null,
      );
      const best = mp4Variants.sort((a, b) => b.bitrate - a.bitrate)[0];
      const url = best?.url ?? variants[0]?.url;
      if (url) mediaUrls.push(url);
    }
  }

  if (Array.isArray(rawMedia.animated_gif)) {
    for (const gif of rawMedia.animated_gif) {
      const variants: any[] = gif?.variants ?? [];
      const url = variants[0]?.url;
      if (url) mediaUrls.push(url);
    }
  }

  const files = mediaUrls.length > 0
    ? await downloadFilesFromUrls(mediaUrls)
    : [];

  return {
    postLink: {
      url: postUrl,
      metadata: {
        platform: "twitter",
        username,
        id: postId,
      },
    },
    username,
    postID: postId,
    originalText: processTwitterText(item),
    timestamp: item?.created_at
      ? typeof item.created_at === "number"
        ? new Date(item.created_at * 1000)
        : new Date(item.created_at)
      : undefined,
    files,
  };
}

/**
 * Seed: list current timeline items, mark all as seen, return count + display name.
 * No media downloaded.
 */
export async function seedTwitterFeed(
  handle: string,
  isPostSeen: (id: string) => boolean,
  markPostSeen: (id: string) => void,
): Promise<{ count: number; profileName: string | null }> {
  const json = await fetchTwitterTimelineJson(handle);
  const items: any[] = Array.isArray(json?.timeline) ? json.timeline : [];
  const profileName: string | null = (typeof json?.user?.name === "string" && json.user.name) ? json.user.name : null;

  const unseen = items.filter((item) => {
    const id = String(item?.tweet_id ?? "");
    return id && !isPostSeen(id);
  });
  for (const item of unseen) {
    const id = String(item?.tweet_id ?? "");
    if (id) markPostSeen(id);
  }
  return { count: unseen.length, profileName };
}

export async function fetchTwitterFeedRapidApi(
  handle: string,
  downloadFilesFromUrls: DownloadFilesFromUrls,
  options?: {
    isPostSeen?: (id: string) => boolean;
    markPostSeen?: (id: string) => void;
    limit?: number;
    markSeenOnly?: boolean;
  },
): Promise<PostData<AnySnsMetadata>[]> {
  const json = await fetchTwitterTimelineJson(handle);
  const items = Array.isArray(json?.timeline) ? json.timeline : [];
  const limit = options?.limit ?? Infinity;
  const getId = (item: any) => String(item?.tweet_id ?? "");
  const toProcess = selectUnseenSlice(
    items,
    getId,
    options?.isPostSeen,
    limit,
  );

  if (options?.markSeenOnly) {
    for (const item of toProcess) {
      const id = getId(item);
      if (id) options?.markPostSeen?.(id);
    }
    return [];
  }

  const out: PostData<AnySnsMetadata>[] = [];
  for (const item of toProcess) {
    const p = await hydrateTwitterTimelineItem(item, downloadFilesFromUrls);
    if (p) {
      const id = getId(item);
      if (id) options?.markPostSeen?.(id);
      out.push(p);
    }
  }
  return out;
}
