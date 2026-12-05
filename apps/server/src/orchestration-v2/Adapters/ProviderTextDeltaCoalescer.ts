import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export interface ProviderTextDeltaUpdate {
  readonly turnId: string;
  readonly itemId: string;
  readonly text: string;
  readonly completed: boolean;
}

export interface ProviderTextDeltaCoalescer {
  readonly append: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly delta: string;
  }) => Effect.Effect<void>;
  readonly complete: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly finalText?: string;
    readonly emitEmpty?: boolean;
  }) => Effect.Effect<string>;
  readonly flushTurn: (turnId: string) => Effect.Effect<void>;
}

interface BufferedProviderText {
  readonly turnId: string;
  readonly itemId: string;
  readonly chunks: string[];
  dirty: boolean;
}

function providerTextBufferKey(turnId: string, itemId: string): string {
  return `${turnId}\u0000${itemId}`;
}

function collapseBufferedText(message: BufferedProviderText): string {
  if (message.chunks.length === 0) return "";
  if (message.chunks.length === 1) return message.chunks[0]!;
  const joined = message.chunks.join("");
  message.chunks.length = 0;
  message.chunks.push(joined);
  return joined;
}

export const makeProviderTextDeltaCoalescer = Effect.fn("makeProviderTextDeltaCoalescer")(
  function* (input: {
    readonly flushIntervalMs: number;
    readonly emit: (update: ProviderTextDeltaUpdate) => Effect.Effect<void>;
  }): Effect.fn.Return<ProviderTextDeltaCoalescer, never, Scope.Scope> {
    const buffered = new Map<string, BufferedProviderText>();
    let flushScheduled = false;
    const flushLock = yield* Semaphore.make(1);
    const coalescerScope = yield* Effect.scope;

    const drain = (options: {
      readonly predicate: (message: BufferedProviderText) => boolean;
      readonly completed: boolean;
      readonly onlyDirty: boolean;
      readonly releaseSchedule?: boolean;
    }) =>
      flushLock.withPermit(
        Effect.gen(function* () {
          const updates: Array<ProviderTextDeltaUpdate> = [];
          const matchedKeys: string[] = [];
          for (const [key, message] of buffered) {
            if (!options.predicate(message) || (options.onlyDirty && !message.dirty)) {
              continue;
            }
            matchedKeys.push(key);
            updates.push({
              turnId: message.turnId,
              itemId: message.itemId,
              text: collapseBufferedText(message),
              completed: options.completed,
            });
          }
          const emitUpdates = Effect.forEach(updates, input.emit, { discard: true });
          yield* options.releaseSchedule === true
            ? emitUpdates.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    flushScheduled = false;
                  }),
                ),
              )
            : emitUpdates;
          for (const key of matchedKeys) {
            const message = buffered.get(key);
            if (!message) continue;
            if (options.completed) {
              buffered.delete(key);
            } else {
              message.dirty = false;
            }
          }
        }),
      );

    const flushDirty = drain({
      predicate: () => true,
      completed: false,
      onlyDirty: true,
      releaseSchedule: true,
    });

    return {
      append: ({ turnId, itemId, delta }) =>
        delta.length === 0
          ? Effect.void
          : Effect.uninterruptible(
              Effect.gen(function* () {
                const shouldSchedule = yield* flushLock.withPermit(
                  Effect.sync(() => {
                    const key = providerTextBufferKey(turnId, itemId);
                    const existing = buffered.get(key);
                    if (existing !== undefined) {
                      existing.chunks.push(delta);
                      existing.dirty = true;
                    } else {
                      buffered.set(key, {
                        turnId,
                        itemId,
                        chunks: [delta],
                        dirty: true,
                      });
                    }
                    if (!flushScheduled) {
                      flushScheduled = true;
                      return true;
                    }
                    return false;
                  }),
                );
                if (shouldSchedule) {
                  yield* Effect.sleep(Duration.millis(Math.max(1, input.flushIntervalMs))).pipe(
                    Effect.andThen(flushDirty),
                    Effect.interruptible,
                    Effect.forkIn(coalescerScope),
                  );
                }
              }),
            ),
      complete: ({ turnId, itemId, finalText, emitEmpty = true }) =>
        flushLock.withPermit(
          Effect.gen(function* () {
            const key = providerTextBufferKey(turnId, itemId);
            const existing = buffered.get(key);
            const text =
              finalText !== undefined
                ? finalText
                : existing !== undefined
                  ? collapseBufferedText(existing)
                  : "";
            if (emitEmpty || text.length > 0) {
              yield* input.emit({ turnId, itemId, text, completed: true });
            }
            buffered.delete(key);
            return text;
          }),
        ),
      flushTurn: (turnId) =>
        drain({
          predicate: (message) => message.turnId === turnId,
          completed: true,
          onlyDirty: false,
        }),
    };
  },
);
