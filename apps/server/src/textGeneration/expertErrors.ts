import { ExpertDelegationErrorCode } from "@coop-code/contracts";
import * as Schema from "effect/Schema";

export class ExpertDelegationError extends Schema.TaggedError<ExpertDelegationError>()(
  "ExpertDelegationError",
  {
    code: ExpertDelegationErrorCode,
    detail: Schema.String,
    retryable: Schema.optionalKey(Schema.Boolean),
    nextActionHint: Schema.optionalKey(Schema.String),
  },
) {}

export const expertError = (code: ExpertDelegationErrorCode, detail: string, retryable = false) =>
  new ExpertDelegationError({ code, detail, ...(retryable && { retryable }) });
