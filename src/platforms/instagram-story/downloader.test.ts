import { describe, expect, it, spyOn, afterEach, mock } from "bun:test";
import * as secrets from "../../secrets";
import { StoryUnavailableError } from "./errors";
import { InstagramStoryDownloader } from "./downloader";

const dl = new InstagramStoryDownloader();

describe("InstagramStoryDownloader.findUrls", () => {
  it("matches a /stories/{username}/{id}/ URL", () => {
    const links = dl.findUrls(
      "dl https://www.instagram.com/stories/someuser/1234567890123456789/",
    );
    expect(links).toHaveLength(1);
    expect(links[0].metadata).toEqual({
      platform: "instagram-story",
      username: "someuser",
      shortcode: "1234567890123456789",
    });
  });

  it("matches without www", () => {
    const links = dl.findUrls(
      "dl https://instagram.com/stories/other.user/9876543210/",
    );
    expect(links).toHaveLength(1);
    expect(links[0].metadata.username).toBe("other.user");
    expect(links[0].metadata.shortcode).toBe("9876543210");
  });

  it("matches URL with query params", () => {
    const links = dl.findUrls(
      "dl https://www.instagram.com/stories/user_name/111/?utm_source=ig",
    );
    expect(links).toHaveLength(1);
    expect(links[0].metadata.shortcode).toBe("111");
  });

  it("finds multiple story URLs in one message", () => {
    const links = dl.findUrls(
      "dl https://www.instagram.com/stories/a/1/ https://www.instagram.com/stories/b/2/",
    );
    expect(links).toHaveLength(2);
    expect(links[0].metadata.username).toBe("a");
    expect(links[1].metadata.username).toBe("b");
  });

  it("matches a bare profile URL", () => {
    const links = dl.findUrls("dl https://www.instagram.com/roses_are_rosie/");
    expect(links).toHaveLength(1);
    expect(links[0].metadata).toEqual({
      platform: "instagram-story",
      username: "roses_are_rosie",
    });
  });

  it("matches a profile URL without www", () => {
    const links = dl.findUrls("dl https://instagram.com/someuser/");
    expect(links).toHaveLength(1);
    expect(links[0].metadata.username).toBe("someuser");
    expect(links[0].metadata.shortcode).toBeUndefined();
  });

  it("does not match post URLs", () => {
    const links = dl.findUrls("dl https://www.instagram.com/p/ABC123/");
    expect(links).toHaveLength(0);
  });

  it("does not match reel URLs", () => {
    const links = dl.findUrls("dl https://www.instagram.com/reel/ABC123/");
    expect(links).toHaveLength(0);
  });
});

describe("Instagram story fallback", () => {
  const story = { pk: "1234567890123456789", taken_at: 1700000000, video_url: "https://example.org/story.mp4" };
  const link = dl.findUrls(`https://instagram.com/stories/user/${story.pk}/`)[0];
  const profile = dl.findUrls("https://instagram.com/user/")[0];
  const downloader = new class extends InstagramStoryDownloader {
    override async downloadImages(urls: string[]) {
      return urls.map(url => Buffer.from(url));
    }
  }();

  afterEach(() => mock.restore());

  function respond(primary: unknown[], backup: unknown[]) {
    spyOn(secrets, "requireSecret").mockReturnValue("test-key");
    return spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ pk: "77" }))
      .mockResolvedValueOnce(Response.json(primary))
      .mockResolvedValueOnce(Response.json({ data: { items: backup } }));
  }

  it("tries the backup when a successful list omits the requested ID", async () => {
    const other = { ...story, pk: "42", video_url: "https://example.org/other.mp4" };
    const calls = respond([other], [other, story]);
    const posts = await downloader.fetchContent(link);
    expect(calls).toHaveBeenCalledTimes(3);
    expect(posts[0].files.map(f => f.buffer.toString())).toEqual([story.video_url]);
  });

  it("tries the backup for an empty profile", async () => {
    respond([], [story]);
    expect(await downloader.fetchContent(profile)).toHaveLength(1);
  });

  it("stops when the first provider has the story", async () => {
    const calls = respond([story], []);
    expect(await downloader.fetchContent(link)).toHaveLength(1);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("reports unavailable after both providers miss", async () => {
    const calls = respond([], []);
    await expect(downloader.fetchContent(link)).rejects.toBeInstanceOf(StoryUnavailableError);
    expect(calls).toHaveBeenCalledTimes(3);
  });
});
