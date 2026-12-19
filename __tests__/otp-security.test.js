/**
 * Tests OTP — le mode test (code renvoyé dans la réponse) est strictement
 * limité en production aux numéros de OTP_TEST_PHONES. Aucun SMS réel.
 */

jest.mock('../config/db', () => ({ getDb: jest.fn() }));
jest.mock('../services/twilio.service', () => ({ sendSms: jest.fn(async () => {}) }));

const express = require('express');
const request = require('supertest');
const { getDb } = require('../config/db');
const { sendSms } = require('../services/twilio.service');
const otpRoutes = require('../routes/otp.routes');
const { createFakeDb } = require('./helpers/fake-db');

const ENV_KEYS = [
  'NODE_ENV',
  'OTP_TEST_MODE',
  'OTP_TEST_PHONES',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_MESSAGING_SERVICE_SID',
  'TWILIO_FROM_NUMBER',
];
let savedEnv;

function setEnv(vars = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
}

const TWILIO_ENV = {
  TWILIO_ACCOUNT_SID: 'AC-factice',
  TWILIO_AUTH_TOKEN: 'token-factice',
  TWILIO_FROM_NUMBER: '+10000000000',
};

let app;
let spies;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  setEnv({});
  sendSms.mockClear();
  const db = createFakeDb({ otp: [] });
  getDb.mockReturnValue(db);
  app = express();
  app.use(express.json());
  app.use('/api/otp', otpRoutes);
  spies = {
    log: jest.spyOn(console, 'log').mockImplementation(() => {}),
    warn: jest.spyOn(console, 'warn').mockImplementation(() => {}),
    error: jest.spyOn(console, 'error').mockImplementation(() => {}),
  };
});

afterEach(() => {
  spies.log.mockRestore();
  spies.warn.mockRestore();
  spies.error.mockRestore();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const requestOtp = (telephone) =>
  request(app).post('/api/otp/request').send({ telephone });

describe('OTP — mode test strict en production', () => {
  test('production + OTP_TEST_MODE=1 + numéro dans OTP_TEST_PHONES → code renvoyé (mode test)', async () => {
    setEnv({
      NODE_ENV: 'production',
      OTP_TEST_MODE: '1',
      OTP_TEST_PHONES: '+242063456789, +242053456789',
    });
    const res = await requestOtp('+242063456789');
    expect(res.status).toBe(200);
    expect(res.body.testMode).toBe(true);
    expect(res.body.otpCode).toMatch(/^[0-9]{6}$/);
    expect(sendSms).not.toHaveBeenCalled();
  });

  test('production + OTP_TEST_MODE=1 + numéro hors liste, sans Twilio → 503, aucun code renvoyé', async () => {
    setEnv({
      NODE_ENV: 'production',
      OTP_TEST_MODE: '1',
      OTP_TEST_PHONES: '+242063456789,+242053456789',
    });
    const res = await requestOtp('+242061111111');
    expect(res.status).toBe(503);
    expect(res.body.otpCode).toBeUndefined();
    expect(res.body.testMode).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/[0-9]{6}/);
    expect(sendSms).not.toHaveBeenCalled();
    // Aucun OTP ne reste en base.
    expect(getDb().__table('otp')).toHaveLength(0);
  });

  test('production + OTP_TEST_MODE=1 sans OTP_TEST_PHONES → aucun numéro autorisé (503)', async () => {
    setEnv({ NODE_ENV: 'production', OTP_TEST_MODE: '1' });
    const res = await requestOtp('+242063456789');
    expect(res.status).toBe(503);
    expect(res.body.otpCode).toBeUndefined();
    expect(sendSms).not.toHaveBeenCalled();
  });

  test('production + OTP_TEST_MODE=0 + Twilio absent → 503 (jamais de bascule auto en mode test)', async () => {
    setEnv({ NODE_ENV: 'production', OTP_TEST_MODE: '0' });
    const res = await requestOtp('+242063456789');
    expect(res.status).toBe(503);
    expect(res.body.otpCode).toBeUndefined();
    expect(sendSms).not.toHaveBeenCalled();
  });

  test('production + OTP_TEST_MODE=0 + Twilio configuré, numéro hors liste → SMS, pas de code dans la réponse', async () => {
    setEnv({ NODE_ENV: 'production', OTP_TEST_MODE: '0', ...TWILIO_ENV });
    const res = await requestOtp('+242061111111');
    expect(res.status).toBe(200);
    expect(res.body.testMode).toBe(false);
    expect(res.body.otpCode).toBeUndefined();
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms.mock.calls[0][0]).toBe('+242061111111');
  });

  test('production + OTP_TEST_MODE=1, numéro dans la liste ET Twilio configuré → mode test uniquement pour ce numéro', async () => {
    setEnv({
      NODE_ENV: 'production',
      OTP_TEST_MODE: '1',
      OTP_TEST_PHONES: '+242063456789',
      ...TWILIO_ENV,
    });
    const allowed = await requestOtp('+242063456789');
    expect(allowed.status).toBe(200);
    expect(allowed.body.testMode).toBe(true);
    expect(allowed.body.otpCode).toBeDefined();
    expect(sendSms).not.toHaveBeenCalled();

    const other = await requestOtp('+242053456789');
    expect(other.status).toBe(200);
    expect(other.body.testMode).toBe(false);
    expect(other.body.otpCode).toBeUndefined();
    expect(sendSms).toHaveBeenCalledTimes(1);
  });

  test('développement sans Twilio : comportement local conservé (code renvoyé)', async () => {
    setEnv({ NODE_ENV: 'development', OTP_TEST_MODE: '0' });
    const res = await requestOtp('+242061111111');
    expect(res.status).toBe(200);
    expect(res.body.testMode).toBe(true);
    expect(res.body.otpCode).toMatch(/^[0-9]{6}$/);
    expect(sendSms).not.toHaveBeenCalled();
  });
});
