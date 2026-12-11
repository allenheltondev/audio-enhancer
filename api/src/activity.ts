// Reports what a user did to the shared rsc-core badge chest, as a `Track Activity` event on the default bus.
// The event contract is in rsc-core's README ("Badge Chest"). Badges for these actions live in rsc-core's catalog.

import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import type { ActivityAction } from "./app.js";

const SERVICE = "audio-enhancer";
const events = new EventBridgeClient({});

export async function putActivity(userId: string, action: ActivityAction, id: string): Promise<void> {
  const result = await events.send(new PutEventsCommand({ Entries: [{
    Source: SERVICE, DetailType: "Track Activity", Detail: JSON.stringify({ id, userId, action, service: SERVICE }),
  }] }));
  // PutEvents reports a rejected entry in the response, not by throwing.
  if (result.FailedEntryCount) throw new Error(`EventBridge rejected the event: ${result.Entries?.[0]?.ErrorMessage ?? "unknown error"}`);
}
