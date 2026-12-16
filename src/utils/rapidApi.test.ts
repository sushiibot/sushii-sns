import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { fetchRapidApi } from "./rapidApi";

afterEach(() => mock.restore());

it("shares quota cooldown across endpoints, preserves the error body and retries after an hour", async () => {
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const message = "You have exceeded the MONTHLY quota for Requests";
  const http = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ message }, { status: 429 }))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([]));
  const response = await fetchRapidApi(new Request("https://primary.test/post"));
  expect(await response.json()).toEqual({ message });
  const stories = new Request("https://primary.test/stories");
  await expect(fetchRapidApi(stories)).rejects.toThrow("cooldown");
  expect((await fetchRapidApi(new Request("https://backup.test/stories"))).ok).toBe(true);
  clock.mockReturnValue(now + 3600000);
  expect((await fetchRapidApi(stories)).ok).toBe(true);
  expect(http).toHaveBeenCalledTimes(3);
});

it("honors Retry-After without extending a temporary limit to an hour", async () => {
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const req = new Request("https://limited.test/profile");
  const http = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "15" } }))
    .mockResolvedValueOnce(Response.json({}));
  await fetchRapidApi(req);
  await expect(fetchRapidApi(req)).rejects.toThrow("cooldown");
  clock.mockReturnValue(now + 15000);
  expect((await fetchRapidApi(req)).ok).toBe(true);
  expect(http).toHaveBeenCalledTimes(2);
});

it("does not infer quota exhaustion from a generic 429", async () => {
  const req = new Request("https://burst.test/profile");
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("Too many requests", { status: 429 }))
    .mockResolvedValueOnce(Response.json({}));
  await fetchRapidApi(req);
  expect((await fetchRapidApi(req)).ok).toBe(true);
});
