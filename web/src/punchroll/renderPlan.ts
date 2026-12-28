// What an export with replaced passages plays, or why it cannot be rendered. This is the export worker's own code (pure
// TypeScript in the API package, whose container image cannot reach this folder), so the editor and the worker
// always agree on an edit.
export { planReplacementRender, withTakeLengths } from "../../../api/src/render-plan";
export type { PlannedReplacement, RefusalReason, RenderPlan, RenderPlanInput, RenderRefusal, RenderSegment } from "../../../api/src/render-plan";
