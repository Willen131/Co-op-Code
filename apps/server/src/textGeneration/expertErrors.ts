import { ExpertDelegationErrorCode } from "@coop-code/contracts";
import * as Schema from "effect/Schema";

export class ExpertDelegationError extends Schema.TaggedError<ExpertDelegationError>()(
  "ExpertDelegationError",
  { code: ExpertDelegationErrorCode, detail: Schema.String },
) {}

export const expertError = (code: ExpertDelegationErrorCode, detail: string) =>
  new ExpertDelegationError({ code, detail });
