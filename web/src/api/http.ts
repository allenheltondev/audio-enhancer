// The real API client: JSON over fetch with a Cognito ID token, and an S3 form POST upload.
import { ApiError, contentTypeOf, type ApiClient, type BlogPost, type OffScript, type PostScript, type Suggestion, type Track, type TrackSummary, type Transcript } from "./types";

export function createHttpClient(baseUrl: string, getToken: () => Promise<string>, onUnauthorized: () => void): ApiClient {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${await getToken()}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = (await response.json().catch(() => undefined)) as (T & { message?: string }) | undefined;
    if (response.status === 401) onUnauthorized();
    if (!response.ok) throw new ApiError(response.status, data?.message ?? `Request failed (${response.status}).`);
    return data as T;
  }
  const track = (data: { track: Track }): Track => ({
    ...data.track, transcriptStatus: data.track.transcriptStatus ?? "NONE", cuts: data.track.cuts ?? [], inserts: data.track.inserts ?? [],
    replacements: data.track.replacements ?? [],
    proofreadStatus: data.track.proofreadStatus ?? "NONE", corrections: data.track.corrections ?? 0, transcriptRevision: data.track.transcriptRevision ?? 0,
  });
  const path = (trackId: string, rest = "") => `/tracks/${encodeURIComponent(trackId)}${rest}`;

  return {
    async listTracks() {
      const data = await request<{ tracks: TrackSummary[]; bookedEnabled?: boolean }>("GET", "/tracks");
      return { tracks: data.tracks, bookedEnabled: !!data.bookedEnabled };
    },
    async getTrack(trackId) {
      return track(await request("GET", `/tracks/${encodeURIComponent(trackId)}`));
    },
    async uploadTrack(file, onProgress, contentId) {
      const created = await request<{ track: Track; upload: { url: string; fields: Record<string, string> } }>(
        "POST", "/tracks", { filename: file.name, contentType: contentTypeOf(file), contentId });
      const form = new FormData();
      for (const [name, value] of Object.entries(created.upload.fields)) form.append(name, value);
      form.append("file", file); // S3 ignores fields after the file, so it goes last
      await postForm(created.upload.url, form, onProgress);
      // Tells the API the file has arrived, which starts transcription and enhancement. If this call is lost,
      // opening the recording starts them instead.
      try {
        return track(await request("POST", `/tracks/${encodeURIComponent(created.track.trackId)}/uploaded`));
      } catch {
        return track(created);
      }
    },
    async enhance(trackId) {
      return track(await request("POST", `/tracks/${encodeURIComponent(trackId)}/enhance`));
    },
    async transcribe(trackId) {
      return track(await request("POST", `/tracks/${encodeURIComponent(trackId)}/transcribe`));
    },
    async getTranscript(t) {
      if (!t.transcriptUrl) throw new ApiError(404, "The transcript is not ready.");
      const response = await fetch(t.transcriptUrl, { cache: "no-store" }); // the same object is rewritten by proofreading
      if (!response.ok) throw new ApiError(response.status, "Could not load the transcript.");
      return (await response.json()) as Transcript;
    },
    async saveEdits(trackId, { cuts, inserts }) {
      return track(await request("PUT", `/tracks/${encodeURIComponent(trackId)}/edits`, { cuts, inserts }));
    },
    async getOffScript(trackId) {
      return (await request<{ offScript: OffScript }>("GET", path(trackId, "/offscript"))).offScript;
    },
    async getSuggestions(trackId) {
      const data = await request<{ transcriptRevision?: number; suggestions?: Suggestion[] }>("GET", path(trackId, "/suggestions"));
      return { transcriptRevision: data.transcriptRevision ?? 0, suggestions: data.suggestions ?? [] };
    },
    async publish(trackId) {
      return track(await request("POST", path(trackId, "/publish")));
    },
    async startExport(trackId, options) {
      return track(await request("POST", `/tracks/${encodeURIComponent(trackId)}/export`, options));
    },
    async proofread(trackId) {
      return track(await request("POST", path(trackId, "/proofread")));
    },
    async revertProofread(trackId) {
      return track(await request("DELETE", path(trackId, "/proofread")));
    },
    async revertCorrections(trackId, indices) {
      return track(await request("POST", path(trackId, "/proofread/revert"), { indices }));
    },
    async getPostScript(contentId) {
      return request<PostScript>("GET", `/posts/${encodeURIComponent(contentId)}/script`);
    },
    async listPosts() {
      return (await request<{ posts: BlogPost[] }>("GET", "/posts")).posts;
    },
    async linkPost(trackId, contentId) {
      return track(await request("PUT", path(trackId, "/post"), { contentId }));
    },
    async unlinkPost(trackId) {
      return track(await request("DELETE", path(trackId, "/post")));
    },
  };
}

/** fetch() can't report upload progress, so this uses XMLHttpRequest. */
function postForm(url: string, form: FormData, onProgress: (fraction: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded / event.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) { onProgress(1); resolve(); }
      else reject(new ApiError(xhr.status, `The upload was rejected (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new ApiError(0, "The upload failed. Check your connection and try again."));
    xhr.send(form);
  });
}
