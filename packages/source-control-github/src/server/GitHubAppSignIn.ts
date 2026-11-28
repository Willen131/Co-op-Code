import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class GitHubAppSessionError extends Schema.TaggedError<GitHubAppSessionError>()(
  "GitHubAppSessionError",
  { host: Schema.String, cause: Schema.Defect() },
) {}

export class GitHubAppSignIn extends Context.Service<
  GitHubAppSignIn,
  {
    /** Whether the server is configured with the app's client ID. */
    readonly enabled: boolean;
    /** The signed-in access token for `host`, refreshed when due; none when not signed in. */
    readonly token: (host: string) => Effect.Effect<Option.Option<string>, GitHubAppSessionError>;
    /** Refreshes on the next `token` when `rejected` is the token GitHub just refused. */
    readonly invalidate: (host: string, rejected: string) => Effect.Effect<void>;
  }
>()("@coop-code/source-control-github/server/GitHubAppSignIn") {}

export const layer = Layer.succeed(GitHubAppSignIn, {
  enabled: false,
  token: Effect.fn("GitHubAppSignIn.token")(() => Effect.succeedNone),
  invalidate: Effect.fn("GitHubAppSignIn.invalidate")(() => Effect.void),
});
