import { assert, it } from "@effect/vitest";

import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git@github.com:CoopCode/coop.git", "CoopCode/coop"],
  ["github.com:CoopCode/coop.git", "CoopCode/coop"],
  ["gitlab.com:CoopCode/platform/coop", "CoopCode/platform/coop"],
  ["https://github.com/CoopCode/coop.git", "CoopCode/coop"],
  ["https://github.com/CoopCode/coop.git?view=compact", "CoopCode/coop"],
  ["https://github.com/CoopCode/coop.git#section", "CoopCode/coop"],
  ["C:/repos/coop", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
