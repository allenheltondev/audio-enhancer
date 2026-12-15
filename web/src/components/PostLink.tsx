// The blog post a recording narrates, from Booked: link one with a searchable picker, see or unlink
// it. Linking a post reruns proofreading against the post's text by itself; after unlinking the panel
// offers to proofread again without it.
import { useEffect, useMemo, useState } from "react";
import { Alert, Button, Card, Input, Modal, Skeleton, Spinner } from "@readysetcloud/ui";
import type { ApiClient, BlogPost, Track } from "../api/types";
import { bookedBaseUrl, bookedPostUrl } from "../booked";
import { CloseIcon, LinkIcon } from "./icons";

const booked = bookedBaseUrl(location.hostname, import.meta.env.VITE_BOOKED_URL);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Props {
  api: ApiClient;
  track: Track;
  /** Links the post with that id, or with none unlinks. Rejects on failure. */
  setPost(contentId: string | undefined): Promise<void>;
  proofread(): void;
  proofreadPending: boolean;
}

export function PostLink({ api, track, setPost, proofread, proofreadPending }: Props) {
  const [picking, setPicking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [error, setError] = useState<string>();
  /** Set after a link or unlink, until proofreading runs again. */
  const [changed, setChanged] = useState<"unlinked">();
  const post = track.post;
  const running = track.proofreadStatus === "RUNNING";
  useEffect(() => { if (running) setChanged(undefined); }, [running]);

  if (!track.bookedEnabled && !post) return null;

  const unlink = async () => {
    setUnlinking(true);
    setError(undefined);
    try {
      await setPost(undefined);
      setChanged("unlinked");
    } catch (e) {
      setError(message(e));
    } finally {
      setUnlinking(false);
    }
  };
  const canProofread = changed && track.transcriptStatus === "READY" && !running;

  return (
    <Card className="post-panel" role="region" aria-label="Blog post">
      <div className="export-row">
        <h2 className="card-title job-title mr-auto"><LinkIcon /> Blog post</h2>
        {track.bookedEnabled && (
          <Button variant={post ? "ghost" : "secondary"} size={post ? "sm" : "md"} disabled={unlinking} onClick={() => setPicking(true)}>
            {post ? "Change" : <><LinkIcon /> Link a blog post</>}
          </Button>
        )}
        {post && <Button variant="ghost" size="sm" loading={unlinking} onClick={() => void unlink()}>Unlink</Button>}
      </div>
      {post ? (
        <p className="job-state">
          <span>Narrates {post.url
            ? <a className="post-title" href={post.url} target="_blank" rel="noreferrer">{post.title}</a>
            : <strong>{post.title}</strong>}. Proofreading checks the transcript against the post's text.
            {booked && <> <a className="post-title" href={bookedPostUrl(booked, post.contentId)} target="_blank" rel="noreferrer">Open in Booked</a></>}</span>
        </p>
      ) : (
        <p className="job-state">Reading one of your posts? Link it, and proofreading fixes names and terms using the post's own spelling.</p>
      )}
      {canProofread && (
        <div className="post-rerun" role="status">
          <span>Proofread again without the post.</span>
          <Button size="sm" loading={proofreadPending} onClick={proofread}>Proofread again</Button>
        </div>
      )}
      {error && <Alert variant="error">{error}</Alert>}
      {picking && (
        <PostPicker api={api} current={post?.contentId} onClose={() => setPicking(false)}
          onPick={async ({ contentId }) => { await setPost(contentId); setError(undefined); setChanged(undefined); setPicking(false); }} />
      )}
    </Card>
  );
}

const formatDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** A modal list of the user's posts, drafts included, filtered by title as they type. */
export function PostPicker({ api, current, heading = "Link a blog post", onClose, onPick }: {
  api: ApiClient; current?: string; heading?: string; onClose(): void; onPick(post: BlogPost): Promise<void> | void;
}) {
  const [posts, setPosts] = useState<BlogPost[]>();
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [linking, setLinking] = useState<string>();
  const [linkError, setLinkError] = useState<string>();

  useEffect(() => {
    let canceled = false;
    setLoadError(undefined);
    api.listPosts().then((list) => { if (!canceled) setPosts(list); }).catch((e: unknown) => { if (!canceled) setLoadError(message(e)); });
    return () => { canceled = true; };
  }, [api, attempt]);

  const shown = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return posts?.filter((p) => terms.every((t) => p.title.toLowerCase().includes(t)));
  }, [posts, query]);

  const pick = async (post: BlogPost) => {
    setLinking(post.contentId);
    setLinkError(undefined);
    try {
      await onPick(post);
    } catch (e) {
      setLinkError(message(e));
      setLinking(undefined);
    }
  };

  return (
    <Modal open onClose={onClose} aria-label={heading} className="post-picker">
      <div className="post-picker-head">
        <h2 className="card-title">{heading}</h2>
        <Button variant="ghost" size="sm" aria-label="Close" onClick={onClose}><CloseIcon /></Button>
      </div>
      <div className="post-picker-body">
        <Input label="Search your posts" type="search" value={query} autoFocus placeholder="Title"
          onChange={(e) => setQuery(e.target.value)} disabled={!posts} />
        {loadError ? (
          <>
            <Alert variant="error">{loadError}</Alert>
            <Button variant="secondary" size="sm" onClick={() => setAttempt((a) => a + 1)}>Try again</Button>
          </>
        ) : !shown ? (
          <div className="post-list" aria-busy="true">
            {[80, 64, 72].map((w) => <Skeleton key={w} className="my-3" width={`${w}%`} height="1rem" />)}
          </div>
        ) : shown.length ? (
          <ul className="post-list" aria-label="Posts">
            {shown.map((post) => (
              <li key={post.contentId}>
                <button type="button" className="post-option" disabled={!!linking} aria-current={post.contentId === current || undefined}
                  onClick={() => void pick(post)}>
                  <span className="post-option-title">
                    {post.title}
                    {post.status === "draft" && <span className="post-status">Draft</span>}
                    {post.status === "scheduled" && <span className="post-status">Scheduled</span>}
                  </span>
                  <span className="post-option-meta">
                    {linking === post.contentId ? <Spinner /> : post.contentId === current ? "Linked" : post.publishDate ? formatDay(post.publishDate) : ""}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="job-state">{posts!.length ? "No post titles match." : "No blog posts in Booked yet."}</p>
        )}
        {linkError && <Alert variant="error">{linkError}</Alert>}
      </div>
    </Modal>
  );
}
