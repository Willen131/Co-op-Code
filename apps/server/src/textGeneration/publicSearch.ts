import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const origin = "https://en.wikipedia.org";
const Pages = Schema.Struct({
  pages: Schema.Array(
    Schema.Struct({ key: Schema.String, title: Schema.String, excerpt: Schema.String }),
  ),
});

export const searchPublicPages = Effect.fn("TextGenerators.searchPublicPages")(function* (
  question: string,
) {
  const url = new URL("/w/rest.php/v1/search/page", origin);
  url.searchParams.set("q", question);
  url.searchParams.set("limit", "5");
  const client = yield* HttpClient.HttpClient;
  return yield* client
    .execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("user-agent", "Co-op-Code-Research/1.0"),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Pages)),
      Effect.map(({ pages }) =>
        pages.slice(0, 5).map(({ key, title, excerpt }) => ({
          title: title.slice(0, 300),
          url: new URL("/wiki/" + encodeURIComponent(key), origin).href,
          excerpt: excerpt.replace(/<[^>]*>/gu, "").slice(0, 1000),
        })),
      ),
      Effect.timeout("7 seconds"),
      Effect.orElseSucceed(() => []),
    );
});
