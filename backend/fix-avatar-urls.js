require('dotenv').config();
const { Client } = require('pg');

const OLD = 'http://localhost:4000';
const NEW = 'https://locallink-rg79.onrender.com';

const c = new Client({ connectionString: process.env.DATABASE_URL });
c.connect().then(async () => {
  // Fix users table
  const u = await c.query(
    `UPDATE users SET "avatarUrl" = REPLACE("avatarUrl", $1, $2)
     WHERE "avatarUrl" LIKE $3 RETURNING email, "avatarUrl"`,
    [OLD, NEW, `${OLD}%`]
  );
  console.log(`Fixed ${u.rowCount} user avatars`);
  u.rows.forEach(r => console.log(' ', r.email, '→', r.avatarUrl));

  // Fix providers table
  const p = await c.query(
    `UPDATE providers SET "avatarUrl" = REPLACE("avatarUrl", $1, $2)
     WHERE "avatarUrl" LIKE $3 RETURNING name, "avatarUrl"`,
    [OLD, NEW, `${OLD}%`]
  );
  console.log(`Fixed ${p.rowCount} provider avatars`);
  p.rows.forEach(r => console.log(' ', r.name, '→', r.avatarUrl));

  // Fix gallery arrays
  const g = await c.query(
    `SELECT id, name, gallery FROM providers WHERE gallery::text LIKE $1`,
    [`%${OLD}%`]
  );
  for (const row of g.rows) {
    const fixed = row.gallery.map(url => url.replace(OLD, NEW));
    await c.query(`UPDATE providers SET gallery = $1 WHERE id = $2`, [fixed, row.id]);
    console.log(`Fixed gallery for ${row.name}`);
  }

  await c.end();
  console.log('\nDone! All localhost URLs replaced with production URL.');
}).catch(e => { console.error(e.message); process.exit(1); });
