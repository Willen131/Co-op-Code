import * as NodeSqlite from "node:sqlite";

function createIndex() {
  const db = new NodeSqlite.DatabaseSync("");
  db.exec(`PRAGMA cache_size = -256;
    CREATE TABLE closed(thread TEXT NOT NULL, terminal TEXT NOT NULL, PRIMARY KEY(thread,terminal)) WITHOUT ROWID`);
  return {
    db,
    add: db.prepare("INSERT OR IGNORE INTO closed VALUES (?, ?)"),
    remove: db.prepare("DELETE FROM closed WHERE thread = ? AND terminal = ?"),
    has: db.prepare("SELECT 1 FROM closed WHERE thread = ? AND terminal IN (?, '') LIMIT 1"),
    removeThread: db.prepare("DELETE FROM closed WHERE thread = ? AND terminal <> ''"),
  };
}

export class ClosedTerminals {
  private index: ReturnType<typeof createIndex> | undefined;

  add(thread: string, terminal: string) {
    (this.index ??= createIndex()).add.run(thread, terminal);
  }

  reopen(thread: string, terminal: string) {
    this.index?.remove.run(thread, terminal);
  }

  has(thread: string, terminal: string) {
    return this.index?.has.get(thread, terminal) !== undefined;
  }

  markThreadDeleted(thread: string) {
    // An old viewer can still request a resume after all per-terminal markers have gone.
    this.add(thread, "");
    this.index!.removeThread.run(thread);
  }

  dispose() {
    this.index?.db.close();
  }
}
