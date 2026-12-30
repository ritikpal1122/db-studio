// Waits for SQL Server and loads mssql.sql once. The ARM image has no sqlcmd to do it with.
import { readFileSync } from 'node:fs';
import sql from 'mssql';

const admin = { server: '127.0.0.1', port: 41433, user: 'sa', password: 'Root-test-1', options: { encrypt: true, trustServerCertificate: true }, pool: { max: 1, min: 1 } };
let pool;
for (let i = 0; !pool; i++) {
  const p = new sql.ConnectionPool(admin);
  p.on('error', () => {});
  try { pool = await p.connect(); } catch (e) {
    if (i > 45) throw e;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
const done = await pool.request().query("SELECT DB_ID('secrets') AS id");
if (!done.recordset[0].id) {
  for (const batch of readFileSync(new URL('./mssql.sql', import.meta.url), 'utf8').split(/^GO$/m)) if (batch.trim()) await pool.request().batch(batch);
}
await pool.close();
