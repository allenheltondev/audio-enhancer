export interface User {
  /** What to show in the header: email or username. */
  name: string;
}

export interface Auth {
  /** Finishes a sign-in redirect if the URL carries one. Call once before rendering. */
  init(): Promise<void>;
  /** The signed-in user, or null. Stable between changes, for useSyncExternalStore. */
  getUser(): User | null;
  subscribe(listener: () => void): () => void;
  /** A valid access token, refreshing it if needed. Rejects (and signs out) if that fails. */
  getAccessToken(): Promise<string>;
  signIn(): void;
  signOut(): void;
}
