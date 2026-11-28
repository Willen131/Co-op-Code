import type { ScheduledTaskWebhookEndpoint } from "@coop-code/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface WebhookAddress {
  readonly address: string;
  readonly copyable: boolean;
  readonly note: string | null;
}

export function webhookAddress(
  endpoint: ScheduledTaskWebhookEndpoint,
  _httpBaseUrl: string | null,
  resolve: MFunctionType = mFallback,
): WebhookAddress {
  return { address: endpoint.path, copyable: false, note: resolve(msg("Offline")) };
}
