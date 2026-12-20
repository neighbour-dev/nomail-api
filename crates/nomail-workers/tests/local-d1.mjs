import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const READ_STATEMENT = /^(SELECT|PRAGMA|EXPLAIN|WITH)\b/i;

function findLocalD1SqlitePath(stateDir) {
  const dir = join(stateDir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  const file = readdirSync(dir).find(entry => entry.endsWith('.sqlite'));
  if (!file) {
    throw new Error(`No local D1 SQLite database found in ${dir}`);
  }
  return join(dir, file);
}

export function execLocalSql(stateDir, command) {
  const db = new DatabaseSync(findLocalD1SqlitePath(stateDir));
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (READ_STATEMENT.test(command.trimStart())) {
      return db.prepare(command).all().map(row => ({ ...row }));
    }
    db.exec(command);
    return [];
  } finally {
    db.close();
  }
}
