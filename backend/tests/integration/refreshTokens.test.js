/**
 * Refresh tokens: stored as SHA-256 of the whole token, looked up exactly.
 * Before, bcrypt compared only the first 72 bytes (the same for every token of
 * a user), so a revoked token still matched another session of the same user,
 * and an old expired row made /refresh answer 500.
 */

const crypto = require('crypto');
const request = require('supertest');
const testDb = require('../setup/testDb');
const testAuth = require('../setup/testAuth');

const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');

describe('Refresh tokens', () => {
  let app;
  let db;
  let admin;

  beforeAll(async () => {
    await testDb.init();
    await testDb.seedBaseData();
    app = require('../setup/testServer').resetApp();
    db = testDb.getDb();
  });

  beforeEach(async () => {
    await testDb.reset();
    await testDb.seedBaseData();
    testAuth.resetCounter();
    admin = await testAuth.createAdmin();
  });

  afterAll(async () => {
    await testDb.close();
  });

  const login = async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: admin.user.username, password: admin.password });
    expect(res.status).toBe(200);
    return res.body.data;
  };
  const refresh = (refreshToken) => request(app).post('/api/auth/refresh').send({ refreshToken });

  it('stores the SHA-256 of the whole token, and two sessions get distinct tokens', async () => {
    const [a, b] = await Promise.all([login(), login()]);

    expect(a.refreshToken).not.toBe(b.refreshToken);
    const rows = await db.RefreshToken.findAll({ where: { user_id: admin.user.id } });
    expect(rows.map(r => r.token_hash).sort()).toEqual([sha256(a.refreshToken), sha256(b.refreshToken)].sort());
  });

  it('refreshes with a valid token, then refuses the rotated one', async () => {
    const session = await login();

    const first = await refresh(session.refreshToken);
    expect(first.status).toBe(200);
    expect(first.body.data.refreshToken).toBeDefined();

    const reused = await refresh(session.refreshToken);
    expect(reused.status).toBe(401);

    const next = await refresh(first.body.data.refreshToken);
    expect(next.status).toBe(200);
  });

  it('refuses a logged-out token even while another session of the same user is active', async () => {
    const phone = await login();
    const laptop = await login();

    const out = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${phone.accessToken}`)
      .send({ refreshToken: phone.refreshToken });
    expect(out.status).toBe(200);

    expect((await refresh(phone.refreshToken)).status).toBe(401);
    expect((await refresh(laptop.refreshToken)).status).toBe(200);
  });

  it('answers 401, not 500, when the stored token has expired', async () => {
    const session = await login();
    await db.RefreshToken.update(
      { expires_at: new Date(Date.now() - 60 * 1000) },
      { where: { token_hash: sha256(session.refreshToken) } }
    );

    const res = await refresh(session.refreshToken);
    expect(res.status).toBe(401);
  });

  it('answers 401, not 500, when the account is deactivated', async () => {
    const session = await login();
    await db.User.update({ is_active: false }, { where: { id: admin.user.id } });

    const res = await refresh(session.refreshToken);
    expect(res.status).toBe(401);
  });

  it('removes the user\'s expired tokens at the next login', async () => {
    const old = await login();
    await db.RefreshToken.update(
      { expires_at: new Date(Date.now() - 60 * 1000) },
      { where: { token_hash: sha256(old.refreshToken) } }
    );

    await login();
    // cleanup is fire-and-forget
    for (let i = 0; i < 40; i++) {
      if (!(await db.RefreshToken.findOne({ where: { token_hash: sha256(old.refreshToken) } }))) break;
      await new Promise(r => setTimeout(r, 25));
    }
    expect(await db.RefreshToken.findOne({ where: { token_hash: sha256(old.refreshToken) } })).toBeNull();
  });

  it('migration revokes active bcrypt tokens and deletes expired ones', async () => {
    const migration = require('../../migrations/20261223200000-revoke-bcrypt-refresh-tokens');
    const future = new Date(Date.now() + 86400 * 1000);
    const past = new Date(Date.now() - 86400 * 1000);
    const session = await login(); // new SHA-256 row, must stay active
    await db.RefreshToken.bulkCreate([
      { user_id: admin.user.id, token_hash: '$2a$10$activebcrypt', expires_at: future },
      { user_id: admin.user.id, token_hash: '$2a$10$expiredbcrypt', expires_at: past }
    ]);

    await migration.up(db.sequelize.getQueryInterface(), db.Sequelize);

    const active = await db.RefreshToken.findOne({ where: { token_hash: '$2a$10$activebcrypt' } });
    expect(active.is_revoked).toBe(true);
    expect(await db.RefreshToken.findOne({ where: { token_hash: '$2a$10$expiredbcrypt' } })).toBeNull();
    const current = await db.RefreshToken.findOne({ where: { token_hash: sha256(session.refreshToken) } });
    expect(current.is_revoked).toBe(false);
  });
});
