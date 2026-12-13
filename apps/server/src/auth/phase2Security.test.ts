import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { makePairingRateLimiter } from "./http.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import { base64UrlEncode, timingSafeEqualBase64Url } from "./utils.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "coop-auth-phase2-test-",
});

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerServerConfig),
);

const layerSessionStore = SessionStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerServerConfig),
);

describe("timingSafeEqualBase64Url", () => {
  it("returns false for unequal length, malformed or empty input instead of throwing", () => {
    const token = base64UrlEncode("session-token");
    expect(timingSafeEqualBase64Url(token, base64UrlEncode("session-token"))).toBe(true);
    for (const other of [
      "",
      "a",
      "not base64url!",
      "===",
      `${token}AAAA`,
      base64UrlEncode("session-tokeN"),
    ]) {
      expect(timingSafeEqualBase64Url(token, other)).toBe(false);
      expect(timingSafeEqualBase64Url(other, token)).toBe(false);
    }
  });
});

describe("makePairingRateLimiter", () => {
  it("evicts the oldest bucket at the 4096 bucket cap", () => {
    const allow = makePairingRateLimiter();
    const flood = (key: string) => Array.from({ length: 30 }, () => allow(key, 0));
    expect(flood("victim").every(Boolean)).toBe(true);
    expect(allow("victim", 0)).toBe(false);
    for (let index = 0; index < 4095; index++) expect(allow(`key-${index}`, 0)).toBe(true);
    expect(allow("victim", 0)).toBe(false);
    expect(allow("key-4095", 0)).toBe(true);
    expect(allow("victim", 0)).toBe(true);
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))(
  "EnvironmentAuth.layer",
  (it) => {
    it.effect("refuses a local browser pairing socket ticket from a non-loopback peer", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const issued = yield* sessions.issue({
          subject: EnvironmentAuth.LOCAL_BROWSER_PAIRING_SUBJECT,
        });
        const ticket = yield* serverAuth.issueWebSocketTicket(
          { sessionId: issued.sessionId },
          { use: "rpc" },
        );
        const upgrade = (remoteAddress: string, headers?: Record<string, string>) => {
          const webRequest = new Request(
            `http://127.0.0.1:3773/ws?wsTicket=${Redacted.value(ticket.ticket)}`,
            headers ? { headers } : undefined,
          );
          Object.assign(webRequest, { socket: { remoteAddress } });
          return serverAuth.authenticateWebSocketUpgrade(
            HttpServerRequest.fromWeb(webRequest).modify({
              remoteAddress: Option.some(remoteAddress),
            }),
            "rpc",
          );
        };
        expect((yield* upgrade("127.0.0.1")).sessionId).toBe(issued.sessionId);
        expect((yield* upgrade("::1")).sessionId).toBe(issued.sessionId);
        for (const remote of ["192.168.1.99", "203.0.113.7"]) {
          expect((yield* Effect.flip(upgrade(remote)))._tag).toBe(
            "ServerAuthInvalidCredentialError",
          );
        }
        expect(
          (yield* Effect.flip(upgrade("127.0.0.1", { "x-forwarded-for": "203.0.113.7" })))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth)),
    );

    it.effect("evicts only the oldest proof-key renewal when the 4097th key is issued", () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const original = { ttl: Duration.hours(1) };
        const oldest = yield* sessions.issue({ ...original, proofKeyThumbprint: "key-0" });
        const second = yield* sessions.issue({ ...original, proofKeyThumbprint: "key-1" });
        for (let index = 0; index < 4097; index++) {
          yield* sessions.issue({ proofKeyThumbprint: `key-${index}`, ttl: Duration.hours(2) });
        }
        const watch = Effect.fn("test.watchRenewal")(function* (session: typeof oldest) {
          const closed = yield* Deferred.make<void>();
          yield* sessions
            .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
            .pipe(
              Effect.andThen(Deferred.succeed(closed, undefined)),
              Effect.forkScoped({ startImmediately: true }),
            );
          return closed;
        });
        const oldestClosed = yield* watch(oldest);
        const secondClosed = yield* watch(second);
        yield* TestClock.adjust(Duration.minutes(90));
        expect(yield* Deferred.isDone(oldestClosed)).toBe(true);
        expect(yield* Deferred.isDone(secondClosed)).toBe(false);
        yield* TestClock.adjust(Duration.minutes(30));
        expect(yield* Deferred.isDone(secondClosed)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore, TestClock.layer()))),
    );

    it.effect("closes a socket at its expiry instead of following a revoked renewal", () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const renewal = { proofKeyThumbprint: "phase2-proof-key", ttl: Duration.hours(1) };
        const original = yield* sessions.issue(renewal);
        const closed = yield* Deferred.make<void>();
        const socket = yield* sessions
          .awaitInvalidation(original.sessionId, renewal.proofKeyThumbprint)
          .pipe(
            Effect.andThen(Deferred.succeed(closed, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
        yield* TestClock.adjust(Duration.minutes(30));
        yield* sessions.revoke((yield* sessions.issue(renewal)).sessionId);
        expect(yield* Deferred.isDone(closed)).toBe(false);
        yield* TestClock.adjust(Duration.minutes(30));
        yield* Fiber.join(socket);
        expect(yield* Deferred.isDone(closed)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore, TestClock.layer()))),
    );
  },
);
