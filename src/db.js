const { Pool } = require('pg');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Internal Coolify/PostgreSQL connections do not offer SSL.
  // Explicitly enable SSL only when an external database requires it.
  ssl: String(process.env.DATABASE_SSL || '').toLowerCase() === 'true'
    ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
    : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', err => {
  console.error('POSTGRES IDLE CONNECTION ERROR', err.code || '', err.message);
});

async function initDb() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  // Serialize schema initialization across API and worker processes.
  for (let attempt = 0; ; attempt++) {
    let client;
    let locked = false;
    try {
      client = await pool.connect();
      await client.query('SELECT pg_advisory_lock(71405290)');
      locked = true;
      const hash = crypto.createHash('sha256').update('startup-v2:'+sql).digest('hex');
      await client.query('CREATE TABLE IF NOT EXISTS app_schema_versions (hash text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
      if ((await client.query('SELECT 1 FROM app_schema_versions WHERE hash=$1',[hash])).rowCount) return;
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      // Historical message reconciliation is not required for startup.
      const startupSql = sql.replace(/\bWITH matched AS \([\s\S]*?AND c\.original_message_id<>m\.canonical_id;/, '');
      await client.query(startupSql);
      await client.query('INSERT INTO app_schema_versions(hash) VALUES($1) ON CONFLICT DO NOTHING',[hash]);
      await client.query('COMMIT');
      return;
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      if (attempt >= 5 || !['40P01', '40001', '55P03'].includes(err.code)) throw err;
    } finally {
      if (client) {
        let destroy = false;
        if (locked) {
          try { await client.query('SELECT pg_advisory_unlock(71405290)'); }
          catch (_) { destroy = true; }
        }
        client.release(destroy);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
  }
}

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
module.exports = { pool, initDb, tx };

