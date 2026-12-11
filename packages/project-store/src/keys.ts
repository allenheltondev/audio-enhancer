const PAD_WIDTH = 16;
function padded(value: number): string { return value.toString(10).padStart(PAD_WIDTH, "0"); }
export interface ItemKey { pk: string; sk: string }
export function projectKey(projectId: string): ItemKey { return { pk: `PROJECT#${projectId}`, sk: "META" }; }
export function trackKey(projectId: string, trackId: string): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `TRACK#${trackId}` }; }
export function statusKey(projectId: string, trackId: string, sequence: number): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `STATUS#${trackId}#${padded(sequence)}` }; }
export function requestKey(projectId: string, requestId: string): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `REQUEST#${requestId}` }; }
export function createRequestKey(ownerHash: string, requestId: string): ItemKey { return { pk: `REQUEST#${ownerHash}#${requestId}`, sk: "RESULT" }; }
export function outboxKey(projectId: string, eventId: string): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `OUTBOX#${eventId}` }; }
export function eventResultKey(consumerName: string, eventId: string): ItemKey { return { pk: `EVENT#${consumerName}#${eventId}`, sk: "RESULT" }; }
export function uploadKey(projectId: string, trackId: string, uploadId: string): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `UPLOAD#${trackId}#${uploadId}` }; }
export function assetKey(projectId: string, trackId: string, assetId: string, version: number): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `ASSET#${trackId}#${assetId}#V${version}` }; }
export function attemptKey(projectId: string, jobId: string, attempt: number): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `ATTEMPT#${jobId}#${padded(attempt)}` }; }
export function jobKey(projectId: string, trackId: string, jobId: string): ItemKey { return { pk: `PROJECT#${projectId}`, sk: `JOB#${trackId}#${jobId}` }; }
export function keyString(key: ItemKey): string { return `${key.pk}\u0000${key.sk}`; }
