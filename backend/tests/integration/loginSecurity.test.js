/**
 * Login security tests
 * - trust proxy 'loopback': req.ip is the client seen by the local nginx
 * - login rate limit: 10 failed attempts per IP per 15 minutes, then 429
 * - audit of successful and failed logins
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const testDb = require('../setup/testDb');
const testAuth = require('../setup/testAuth');

// Same setting as src/server.js (server.js cannot be required in tests:
// it connects to the database and starts listening on import)
function createApp() {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));
  app.use('/api/auth', require('../../src/routes/auth'));
  return app;
}

// auditService.log is fire-and-forget: wait for the row to be written
async function waitForAudit(where) {
  for (let i = 0; i < 40; i++) {
    const rows = await testDb.getDb().AuditLog.findAll({ where });
    if (rows.length > 0) return rows;
    await new Promise(r => setTimeout(r, 25));
  }
  return [];
}

describe('Login security', () => {
  let app;
  let admin;

  beforeAll(async () => {
    await testDb.init();
    await testDb.seedBaseData();
    app = createApp();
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

  const login = (ip, username, password) =>
    request(app)
      .post('/api/auth/login')
      .set('X-Forwarded-For', ip)
      .set('User-Agent', 'jest-agent')
      .send({ username, password });

  describe('trust proxy', () => {
    it('server.js trusts only a loopback proxy', () => {
      const source = fs.readFileSync(path.join(__dirname, '../../src/server.js'), 'utf8');
      expect(source).toMatch(/app\.set\('trust proxy', 'loopback'\)/);
    });

    it('uses the address added by the local proxy, not the forged start of X-Forwarded-For', async () => {
      const res = await request(app).get('/ip').set('X-Forwarded-For', '1.2.3.4, 203.0.113.7');
      expect(res.body.ip).toBe('203.0.113.7');
    });
  });

  describe('rate limit on POST /api/auth/login', () => {
    it('answers 429 after 10 failures from one IP, while another IP can still log in', async () => {
      for (let i = 0; i < 10; i++) {
        const res = await login('198.51.100.10', 'nobody', 'WrongPassword1!');
        expect(res.status).toBe(401);
      }

      // 11th attempt from the same IP is blocked, even with the right password
      const blocked = await login('198.51.100.10', admin.user.username, admin.password);
      expect(blocked.status).toBe(429);
      expect(blocked.body.success).toBe(false);

      // Another IP is not affected
      const other = await login('198.51.100.20', admin.user.username, admin.password);
      expect(other.status).toBe(200);
    });

    it('does not count successful logins', async () => {
      for (let i = 0; i < 9; i++) {
        expect((await login('198.51.100.30', 'nobody', 'WrongPassword1!')).status).toBe(401);
      }
      for (let i = 0; i < 5; i++) {
        expect((await login('198.51.100.30', admin.user.username, admin.password)).status).toBe(200);
      }
      // 10th failure is still allowed, the next request is blocked
      expect((await login('198.51.100.30', 'nobody', 'WrongPassword1!')).status).toBe(401);
      expect((await login('198.51.100.30', admin.user.username, admin.password)).status).toBe(429);
    });

    it('does not blacklist the IP when the limit is hit', async () => {
      for (let i = 0; i < 11; i++) {
        await login('198.51.100.40', 'nobody', 'WrongPassword1!');
      }
      const count = await testDb.getDb().IpBlacklist.count();
      expect(count).toBe(0);
    });

    it('does not rate limit /refresh', async () => {
      for (let i = 0; i < 12; i++) {
        const res = await request(app)
          .post('/api/auth/refresh')
          .set('X-Forwarded-For', '198.51.100.50')
          .send({ refreshToken: 'invalid' });
        expect(res.status).not.toBe(429);
      }
    });
  });

  describe('audit of logins', () => {
    it('records a successful login with IP and user agent', async () => {
      const res = await login('203.0.113.5', admin.user.username, admin.password);
      expect(res.status).toBe(200);

      const rows = await waitForAudit({ action: 'LOGIN', user_id: admin.user.id });
      expect(rows).toHaveLength(1);
      expect(rows[0].ip_address).toBe('203.0.113.5');
      expect(rows[0].user_agent).toBe('jest-agent');
    });

    it('records a wrong password with the account username, never the password', async () => {
      await login('203.0.113.6', admin.user.username, 'WrongPassword1!');

      const rows = await waitForAudit({ action: 'LOGIN_FAILED' });
      expect(rows).toHaveLength(1);
      expect(rows[0].username).toBe(admin.user.username);
      expect(rows[0].user_id).toBe(admin.user.id);
      expect(rows[0].ip_address).toBe('203.0.113.6');
      expect(rows[0].user_agent).toBe('jest-agent');
      expect(rows[0].error_message).toBe('Mot de passe incorrect');
      expect(JSON.stringify(rows[0].toJSON())).not.toContain('WrongPassword1!');
    });

    it('records an unknown account as "inconnu" without the typed text', async () => {
      await login('203.0.113.7', 'MySecretPass!', 'WrongPassword1!');

      const rows = await waitForAudit({ action: 'LOGIN_FAILED' });
      expect(rows).toHaveLength(1);
      expect(rows[0].username).toBe('inconnu');
      expect(rows[0].user_id).toBeNull();
      expect(rows[0].error_message).toBe('Utilisateur inconnu');
      const json = JSON.stringify(rows[0].toJSON());
      expect(json).not.toContain('MySecretPass!');
      expect(json).not.toContain('WrongPassword1!');
    });

    it('still logs in when the audit write fails', async () => {
      const spy = jest.spyOn(testDb.getDb().AuditLog, 'create').mockRejectedValue(new Error('audit down'));
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await login('203.0.113.8', admin.user.username, admin.password);
        expect(res.status).toBe(200);
      } finally {
        spy.mockRestore();
        errSpy.mockRestore();
      }
    });
  });
});
