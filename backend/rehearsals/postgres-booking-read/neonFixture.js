import assert from 'node:assert/strict';
import pg from 'pg';

const database = 'asan_renewal_qa';
const user = 'asan_renewal_qa_run';
const directHost = /^ep-[a-z0-9-]+\.c-\d+\.[a-z0-9-]+\.aws\.neon\.tech$/;

export async function openNeonFixture({host, password}) {
  assert.ok(directHost.test(host ?? '') && !host.includes('-pooler.'), 'Use the private, direct QA endpoint');
  assert.ok(password, 'A temporary QA credential is required');
  const pool = new pg.Pool({
    host, port: 5432, database, user, password,
    ssl: {rejectUnauthorized: true}, enableChannelBinding: true,
    max: 16, connectionTimeoutMillis: 20000,
    statement_timeout: 20000, lock_timeout: 15000,
    application_name: 'asan-renewal-qa',
  });
  pool.on('error', error => process.stderr.write('Idle QA connection ended: ' + (error.code ?? error.name) + '\n'));
  let gate = null;
  try {
    const check = await pool.query(`
      SELECT current_database() AS db, current_user AS role,
        current_setting('server_version_num')::int AS version,
        has_database_privilege(current_database(),'CREATE') AS database_create,
        has_schema_privilege('booking_probe','CREATE') AS schema_create,
        ARRAY(SELECT c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='booking_probe' AND c.relkind='r' ORDER BY c.relname) AS test_tables,
        ARRAY(SELECT nspname::text FROM pg_namespace
          WHERE nspname NOT LIKE 'pg_%'
            AND nspname NOT IN ('information_schema','public')) AS others,
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relkind IN ('r','p','m','v','f')) AS public_objects
    `);
    const state = check.rows[0];
    assert.equal(state.db, database);
    assert.equal(state.role, user);
    assert.equal(state.database_create, false, 'QA login must not be able to create schemas');
    assert.equal(state.schema_create, false, 'QA login must not own the test schema');
    assert.deepEqual(state.others, ['booking_probe'], 'QA schema must be isolated');
    assert.deepEqual(state.test_tables, ['bookings','children','driver_requests','payments','renewal_drivers','renewal_parent_locks']);
    assert.equal(state.public_objects, 0, 'QA database must start without user tables/views');
    const empty = await pool.query(`
      SELECT NOT EXISTS(SELECT FROM booking_probe.bookings)
        AND NOT EXISTS(SELECT FROM booking_probe.children)
        AND NOT EXISTS(SELECT FROM booking_probe.driver_requests)
        AND NOT EXISTS(SELECT FROM booking_probe.payments)
        AND NOT EXISTS(SELECT FROM booking_probe.renewal_drivers)
        AND NOT EXISTS(SELECT FROM booking_probe.renewal_parent_locks) AS all_empty
    `);
    assert.equal(empty.rows[0].all_empty,true,'QA tables must be empty before rehearsal');
    process.stdout.write('Verified empty, dedicated QA database on PostgreSQL ' + Math.trunc(state.version / 10000) + '\n');
  } catch (error) {
    await pool.end();
    throw error;
  }

  return {
    query: (sql, params) => pool.query(sql, params),
    exec: sql => pool.query(sql),
    async transaction(fn) {
      const activeGate = gate;
      const client = await pool.connect();
      let discarded;
      try {
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        if (activeGate) {
          const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
          await activeGate.join(pid);
        }
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) { discarded = rollbackError; }
        throw error;
      } finally {
        client.release(discarded);
      }
    },
    async race(size, run) {
      assert.equal(gate, null);
      const pids = new Set();
      let release;
      let abort;
      const ready = new Promise((resolve, reject) => { release = resolve; abort = reject; });
      ready.catch(() => {}); // The first connection may itself fail before attaching.
      const timeout = setTimeout(() => abort(new Error('QA transactions did not all reach the start barrier')), 30000);
      gate = {
        async join(pid) {
          pids.add(pid);
          if (pids.size === size) release();
          await ready;
        },
      };
      try {
        const results = await run();
        assert.equal(pids.size, size, 'independent physical PostgreSQL connections');
        process.stdout.write('Race verified ' + pids.size + ' simultaneous PostgreSQL transactions with distinct backend IDs\n');
        return results;
      } finally {
        clearTimeout(timeout);
        abort(new Error('QA race ended'));
        gate = null;
      }
    },
    close: () => pool.end(),
  };
}
