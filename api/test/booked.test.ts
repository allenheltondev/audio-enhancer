import assert from "node:assert/strict";
import { test } from "node:test";
import { BookedError, createBookedClient } from "../src/booked.js";

/** A fetch that answers from `answer(url)` and records each request's URL and Authorization header. */
function fakeFetch(answer: (url: URL) => Response | Promise<Response>) {
  const requests: { url: URL; authorization: string | null }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    return answer(url);
  }) as typeof fetch;
  return { fetcher, requests };
}
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const row = (id: string, title: string, publish_date: string | null, extra: Record<string, unknown> = {}) =>
  ({ content_id: id, type: "blog", title, slug: id, status: "published", publish_date, canonical_url: `https://blog.example/${id}`, ...extra });

test("booked: lists every page, newest first, forwarding the caller's token; short and empty pages do not stop it", async () => {
  const pages: Record<string, unknown> = {
    "": { content: [row("a", "Older post", "2026-01-05")], nextStartKey: "k1" },
    k1: { content: [], nextStartKey: "k2" }, // filtered out after the page limit: keep going
    k2: { content: [row("b", "Newest post", "2026-11-30"), row("c", "Undated", null, { canonical_url: null }),
      row("d", "A draft", null, { status: "draft", canonical_url: null, updated_at: "2026-12-10T09:00:00Z" }),
      row("e", "Scheduled", "2026-12-20", { status: "scheduled" }),
      row("f", "Archived", "2026-12-01", { status: "archived" })], nextStartKey: null },
  };
  const { fetcher, requests } = fakeFetch((url) => ok(pages[url.searchParams.get("startKey") ?? ""]));
  const booked = createBookedClient("https://api.booked.example/", { fetch: fetcher });
  const posts = await booked.listPosts("Bearer id-token");
  // Drafts and scheduled posts are listed, archived ones are not; a draft sorts by when it last changed.
  assert.deepEqual(posts, [
    { contentId: "e", title: "Scheduled", publishDate: "2026-12-20", url: "https://blog.example/e", slug: "e", status: "scheduled", updatedAt: null },
    { contentId: "d", title: "A draft", publishDate: null, url: null, slug: "d", status: "draft", updatedAt: "2026-12-10T09:00:00Z" },
    { contentId: "b", title: "Newest post", publishDate: "2026-11-30", url: "https://blog.example/b", slug: "b", status: "published", updatedAt: null },
    { contentId: "a", title: "Older post", publishDate: "2026-01-05", url: "https://blog.example/a", slug: "a", status: "published", updatedAt: null },
    { contentId: "c", title: "Undated", publishDate: null, url: null, slug: "c", status: "published", updatedAt: null },
  ]);
  assert.equal(requests.length, 3);
  assert.equal(requests[0]!.url.origin + requests[0]!.url.pathname, "https://api.booked.example/content");
  assert.deepEqual(Object.fromEntries(requests[0]!.url.searchParams), { type: "blog", limit: "500" });
  assert.equal(requests[2]!.url.searchParams.get("startKey"), "k2");
  assert.ok(requests.every((r) => r.authorization === "Bearer id-token"));
});

test("booked: paging stops at a cap even if Booked keeps returning a cursor", async () => {
  const { fetcher, requests } = fakeFetch(() => ok({ content: [], nextStartKey: "again" }));
  assert.deepEqual(await createBookedClient("https://b.example", { fetch: fetcher }).listPosts("Bearer t"), []);
  assert.equal(requests.length, 20);
});

test("booked: gets one post with its Markdown; a bare token gets the Bearer prefix", async () => {
  const { fetcher, requests } = fakeFetch(() => ok(row("p/1", "A post", "2026-02-02", { content_markdown: "# Hi" })));
  const post = await createBookedClient("https://b.example", { fetch: fetcher }).getPost("raw-token", "p/1");
  assert.deepEqual(post, { contentId: "p/1", title: "A post", publishDate: "2026-02-02", url: "https://blog.example/p/1", slug: null, status: "published", updatedAt: null, markdown: "# Hi" });
  assert.equal(requests[0]!.url.pathname, "/content/p%2F1");
  assert.equal(requests[0]!.authorization, "Bearer raw-token");
});

const kindOf = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { assert.ok(error instanceof BookedError); return error.kind; }
  assert.fail("expected a BookedError");
};

test("booked: 401 and 403 mean Booked does not accept the token; 404 is not found", async () => {
  for (const status of [401, 403]) {
    const { fetcher } = fakeFetch(() => new Response(JSON.stringify({ message: "Unauthorized" }), { status }));
    const booked = createBookedClient("https://b.example", { fetch: fetcher });
    assert.equal(await kindOf(booked.listPosts("Bearer t")), "unauthorized");
    assert.equal(await kindOf(booked.getPost("Bearer t", "x")), "unauthorized");
  }
  const { fetcher } = fakeFetch(() => new Response("{}", { status: 404 }));
  assert.equal(await kindOf(createBookedClient("https://b.example", { fetch: fetcher }).getPost("Bearer t", "x")), "not_found");
});

test("booked: unreachable, 5xx, a bad body and a timeout are all 'unavailable'", async () => {
  const cases: (() => Promise<Response>)[] = [
    async () => { throw new TypeError("fetch failed"); },
    async () => new Response("oops", { status: 503 }),
    async () => new Response("<html>", { status: 200 }),
    async () => ok({ items: [] }),
  ];
  for (const answer of cases) {
    const { fetcher } = fakeFetch(answer);
    assert.equal(await kindOf(createBookedClient("https://b.example", { fetch: fetcher }).listPosts("Bearer t")), "unavailable");
  }
  // A fetch that only ends when aborted: the client's timeout aborts it.
  const hanging = (async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  })) as typeof fetch;
  const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout does not hold the event loop open by itself
  assert.equal(await kindOf(createBookedClient("https://b.example", { fetch: hanging, timeoutMs: 20 }).getPost("Bearer t", "x")), "unavailable");
  clearTimeout(keepAlive);
});
