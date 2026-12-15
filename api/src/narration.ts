// Tells Booked where the narration of a blog post stands, as a `Narration Updated` event on the default bus.
// Booked keeps the latest state on the post (its side: functions/narration-updated in content-tracking), so
// the post's page can show the narration without calling this app. The contract is in this repo's README
// ("Linking blog posts").

import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import type { NarrationUpdate } from "./app.js";

const SERVICE = "audio-enhancer";
const events = new EventBridgeClient({});

export async function putNarration(update: NarrationUpdate): Promise<void> {
  const result = await events.send(new PutEventsCommand({ Entries: [{
    Source: SERVICE, DetailType: "Narration Updated", Detail: JSON.stringify(update),
  }] }));
  // PutEvents reports a rejected entry in the response, not by throwing.
  if (result.FailedEntryCount) throw new Error(`EventBridge rejected the event: ${result.Entries?.[0]?.ErrorMessage ?? "unknown error"}`);
}
