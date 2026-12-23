/**
 * GET /api/calendar/callback is public (Google redirects the browser to it).
 * Its "state" must be the signed value from getAuthUrl, never a raw user ID,
 * otherwise anyone could link their own Google account to another user.
 */

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const testDb = require('../setup/testDb');

// Real state helpers, mocked Google calls
jest.mock('../../src/services/googleCalendar.service', () => {
  const actual = jest.requireActual('../../src/services/googleCalendar.service');
  return {
    ...actual,
    getTokensFromCode: jest.fn(async () => ({ access_token: 'a', refresh_token: 'r', expiry_date: Date.now() })),
    saveUserTokens: jest.fn(async (userId) => ({ id: userId, username: 'dietitian', google_calendar_sync_enabled: true }))
  };
});

const googleCalendarService = require('../../src/services/googleCalendar.service');

describe('GET /api/calendar/callback', () => {
  let app;
  const userId = '11111111-2222-4333-8444-555555555555';

  beforeAll(async () => {
    await testDb.init();
    app = express();
    app.use('/api/calendar', require('../../src/routes/googleCalendar'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await testDb.close();
  });

  it('links the account of the user named in a valid signed state', async () => {
    const state = googleCalendarService.signOAuthState(userId);

    const res = await request(app).get('/api/calendar/callback').query({ code: 'google-code', state });

    expect(res.status).toBe(200);
    expect(googleCalendarService.saveUserTokens).toHaveBeenCalledWith(userId, expect.any(Object));
  });

  it('puts a signed state, not the raw user ID, in the Google URL', () => {
    process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client';
    const url = new URL(googleCalendarService.getAuthUrl(userId));
    const state = url.searchParams.get('state');

    expect(state).not.toBe(userId);
    expect(googleCalendarService.verifyOAuthState(state)).toBe(userId);
  });

  it.each([
    ['a raw user ID', () => userId],
    ['a state signed with another secret', () => jwt.sign({ sub: userId, purpose: 'google_calendar_oauth' }, 'x'.repeat(40))],
    ['a JWT signed for another purpose', () => jwt.sign({ sub: userId, type: 'access' }, process.env.JWT_SECRET)],
    ['an expired state', () => jwt.sign({ sub: userId, purpose: 'google_calendar_oauth' }, process.env.JWT_SECRET, { expiresIn: -10 })]
  ])('rejects %s without contacting Google', async (label, makeState) => {
    const res = await request(app).get('/api/calendar/callback').query({ code: 'google-code', state: makeState() });

    expect(res.status).toBe(400);
    expect(googleCalendarService.getTokensFromCode).not.toHaveBeenCalled();
    expect(googleCalendarService.saveUserTokens).not.toHaveBeenCalled();
  });
});
