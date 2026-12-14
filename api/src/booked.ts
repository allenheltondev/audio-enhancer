// Booked, the owner's content app, holds the blog posts most recordings narrate. Its API is called
// from here (its CORS only allows its own dashboard) with the caller's own Cognito ID token: Booked
// accepts tokens issued to this app's client and reads the same user from the token's `sub`.

/** A blog post, as listed: a draft, a scheduled post or a published one. */
export type PostStatus = "draft" | "scheduled" | "published";

export interface BlogPost {
  contentId: string;
  title: string;
  /** YYYY-MM-DD, or null when Booked has none. */
  publishDate: string | null;
  url: string | null;
  /** Where the post is in Booked. Posts with no status there read as published. */
  status: PostStatus;
  /** When the post was last changed in Booked (ISO), when Booked says. Orders posts with no publish date. */
  updatedAt?: string | null;
  /** Booked's kebab-case slug for the post, when it has one. */
  slug: string | null;
}

export interface BlogPostWithText extends BlogPost {
  /** Hugo Markdown, front matter removed. */
  markdown: string;
}

export interface Booked {
  /** Blog posts that are not archived (drafts included), newest first. `authorization` is the caller's Authorization header. */
  listPosts(authorization: string): Promise<BlogPost[]>;
  getPost(authorization: string, contentId: string): Promise<BlogPostWithText>;
}

/** Why a call to Booked failed: it refused the token, the post does not exist, or Booked could not be reached. */
export class BookedError extends Error {
  constructor(readonly kind: "unauthorized" | "not_found" | "unavailable", message: string) {
    super(message);
    this.name = "BookedError";
  }
}

/** Booked filters after its page limit, so pages can be short or empty; this caps how many are read. */
const MAX_PAGES = 20;
const PAGE_SIZE = 500;

interface ContentRow {
  content_id?: unknown; title?: unknown; status?: unknown; updated_at?: unknown; slug?: unknown; publish_date?: unknown; canonical_url?: unknown; content_markdown?: unknown;
}

const asPost = (row: ContentRow): BlogPost | undefined => typeof row.content_id === "string" && typeof row.title === "string"
  ? { contentId: row.content_id, title: row.title,
    publishDate: typeof row.publish_date === "string" ? row.publish_date : null,
    status: row.status === "draft" || row.status === "scheduled" ? row.status : "published",
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
    url: typeof row.canonical_url === "string" && /^https?:\/\//.test(row.canonical_url) ? row.canonical_url : null,
    slug: typeof row.slug === "string" && /^[a-z0-9][a-z0-9-]{0,199}$/.test(row.slug) ? row.slug : null }
  : undefined;

export function createBookedClient(baseUrl: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Booked {
  const base = baseUrl.replace(/\/+$/, "");
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  /** GETs a path; `signal` bounds the whole operation (all pages of a listing), not each request. */
  async function get(path: string, authorization: string, signal: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        headers: { authorization: /^bearer /i.test(authorization) ? authorization : `Bearer ${authorization}`, accept: "application/json" },
        signal,
      });
    } catch (error) {
      throw new BookedError("unavailable", `Booked could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 401 || response.status === 403) throw new BookedError("unauthorized", `Booked refused the sign-in (${response.status}).`);
    if (response.status === 404) throw new BookedError("not_found", "Booked has no such post.");
    if (!response.ok) throw new BookedError("unavailable", `Booked answered ${response.status}.`);
    try {
      return await response.json();
    } catch {
      throw new BookedError("unavailable", "Booked answered with something other than JSON.");
    }
  }

  return {
    async listPosts(authorization) {
      const signal = AbortSignal.timeout(timeoutMs);
      const posts: BlogPost[] = [];
      let startKey: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const query = new URLSearchParams({ type: "blog", limit: String(PAGE_SIZE), ...(startKey ? { startKey } : {}) });
        const body = (await get(`/content?${query}`, authorization, signal)) as { content?: unknown; nextStartKey?: unknown } | undefined;
        if (!Array.isArray(body?.content)) throw new BookedError("unavailable", "Booked's content list had an unexpected shape.");
        for (const row of body.content as ContentRow[]) {
          // Every status is listed, since narration usually happens while the post is still a draft.
          if (row?.status === "archived") continue;
          const post = asPost(row ?? {});
          if (post) posts.push(post);
        }
        if (typeof body.nextStartKey !== "string" || !body.nextStartKey) break;
        startKey = body.nextStartKey;
      }
      // Newest first, by publish date; a post without one (most drafts) goes by when it was last changed.
      const when = (p: BlogPost) => p.publishDate ?? p.updatedAt?.slice(0, 10) ?? "";
      return posts.sort((a, b) => when(b).localeCompare(when(a)) || a.title.localeCompare(b.title));
    },
    async getPost(authorization, contentId) {
      const row = (await get(`/content/${encodeURIComponent(contentId)}`, authorization, AbortSignal.timeout(timeoutMs))) as ContentRow | undefined;
      const post = asPost(row ?? {});
      if (!post) throw new BookedError("unavailable", "Booked's post had an unexpected shape.");
      return { ...post, markdown: typeof row?.content_markdown === "string" ? row.content_markdown : "" };
    },
  };
}
