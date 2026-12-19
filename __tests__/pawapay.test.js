/**
 * Tests PawaPay — modes mock / sandbox / live, validations de configuration,
 * vérification des callbacks et idempotence.
 *
 * Aucun appel réseau réel : fetch est remplacé par un mock. Aucun secret réel
 * n'est utilisé (valeurs factices uniquement).
 */

jest.mock('../config/db', () => ({ getDb: jest.fn() }));
jest.mock('../payments/services/escrow.service', () => ({
  hold: jest.fn(async () => ({ escrows: [], totalBloqueFcfa: 0 })),
  refundAllForCommande: jest.fn(async () => []),
}));
jest.mock('../services/order-notify.service', () => ({
  notifyPaymentConfirmed: jest.fn(async () => {}),
}));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const { loadConfig, describeConfig, SANDBOX_BASE_URL, LIVE_BASE_URL } = require('../payments/config/pawapay.config');
const pawapay = require('../payments/services/pawapay.service');
const { verifyCallbackSignature } = require('../payments/services/pawapay-callback-signature.service');
const depositWebhook = require('../payments/webhooks/pawapay-deposit.webhook');
const payoutWebhook = require('../payments/webhooks/pawapay-payout.webhook');
const refundWebhook = require('../payments/webhooks/pawapay-refund.webhook');
const { createFakeDb } = require('./helpers/fake-db');
const { getDb } = require('../config/db');

const ENV_KEYS = [
  'PAWAPAY_MODE',
  'PAYMENT_MODE',
  'PAWAPAY_API_BASE',
  'PAWAPAY_BASE_URL',
  'PAWAPAY_SANDBOX_API_KEY',
  'PAWAPAY_LIVE_API_KEY',
  'PAWAPAY_API_KEY',
  'PAWAPAY_WEBHOOK_SECRET',
  'PAWAPAY_CALLBACK_PUBLIC_KEY',
];

const SANDBOX_TOKEN = 'sandbox-token-factice-000';
const LIVE_TOKEN = 'live-token-factice-000';

function setEnv(vars = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

let consoleSpies;

beforeEach(() => {
  setEnv({});
  global.fetch = jest.fn();
  consoleSpies = {
    log: jest.spyOn(console, 'log').mockImplementation(() => {}),
    warn: jest.spyOn(console, 'warn').mockImplementation(() => {}),
    error: jest.spyOn(console, 'error').mockImplementation(() => {}),
  };
});

afterEach(() => {
  consoleSpies.log.mockRestore();
  consoleSpies.warn.mockRestore();
  consoleSpies.error.mockRestore();
  delete global.fetch;
});

function loggedText() {
  return [
    ...consoleSpies.log.mock.calls,
    ...consoleSpies.warn.mock.calls,
    ...consoleSpies.error.mock.calls,
  ]
    .flat()
    .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
    .join('\n');
}

describe('Configuration PawaPay — modes mock / sandbox / live', () => {
  test('mode par défaut = mock, sans URL ni token', () => {
    const cfg = loadConfig();
    expect(cfg.mode).toBe('mock');
    expect(cfg.valid).toBe(true);
    expect(cfg.baseUrl).toBeNull();
    expect(cfg.token).toBe('');
    expect(pawapay.getMode()).toBe('mock');
  });

  test('mock : aucun appel réseau, même si une URL et un token sandbox sont présents', async () => {
    setEnv({
      PAWAPAY_MODE: 'mock',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    const res = await pawapay.initiateDeposit({
      depositId: 'dp_mock',
      montantFcfa: 1000,
      methode: 'mtn_money',
      numeroCompte: '+242061111111',
    });
    expect(res.ok).toBe(true);
    expect(res.simulated).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('sandbox : URL sandbox + token sandbox, isLive() reste faux', async () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(true);
    expect(cfg.baseUrl).toBe(SANDBOX_BASE_URL);
    expect(pawapay.isLive()).toBe(false);
    expect(pawapay.isSandbox()).toBe(true);

    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_1', status: 'ACCEPTED' }));
    const res = await pawapay.initiateDeposit({
      depositId: 'dp_1',
      montantFcfa: 1000,
      methode: 'mtn_money',
      numeroCompte: '+242061111111',
    });
    expect(res.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe(`${SANDBOX_BASE_URL}/deposits`);
    expect(opts.headers.Authorization).toBe(`Bearer ${SANDBOX_TOKEN}`);
  });

  test('live : URL production + token production', async () => {
    setEnv({
      PAWAPAY_MODE: 'live',
      PAWAPAY_API_BASE: LIVE_BASE_URL,
      PAWAPAY_LIVE_API_KEY: LIVE_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(true);
    expect(cfg.baseUrl).toBe(LIVE_BASE_URL);
    expect(pawapay.isLive()).toBe(true);

    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_2', status: 'ACCEPTED' }));
    const res = await pawapay.initiateDeposit({
      depositId: 'dp_2',
      montantFcfa: 2500,
      methode: 'airtel_money',
      numeroCompte: '+242051111111',
    });
    expect(res.ok).toBe(true);
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe(`${LIVE_BASE_URL}/deposits`);
    expect(opts.headers.Authorization).toBe(`Bearer ${LIVE_TOKEN}`);
  });

  test('isLive() ne dépend plus de la présence d’une clé (live sans clé → invalide)', async () => {
    setEnv({ PAWAPAY_MODE: 'live' });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('PAWAPAY_LIVE_API_KEY');
    const res = await pawapay.initiateDeposit({ depositId: 'dp_3', montantFcfa: 1000, methode: 'mtn_money', numeroCompte: '+242061111111' });
    expect(res.ok).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('sandbox avec URL production → configuration invalide, aucun appel réseau', async () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: LIVE_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('incohérente');
    const res = await pawapay.initiateDeposit({ depositId: 'dp_4', montantFcfa: 1000, methode: 'mtn_money', numeroCompte: '+242061111111' });
    expect(res.ok).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('live avec URL sandbox → configuration invalide, aucun appel réseau', async () => {
    setEnv({
      PAWAPAY_MODE: 'live',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_LIVE_API_KEY: LIVE_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('incohérente');
    const res = await pawapay.initiateDeposit({ depositId: 'dp_5', montantFcfa: 1000, methode: 'mtn_money', numeroCompte: '+242061111111' });
    expect(res.ok).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('live avec seulement le token sandbox → invalide', () => {
    setEnv({
      PAWAPAY_MODE: 'live',
      PAWAPAY_API_BASE: LIVE_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('PAWAPAY_LIVE_API_KEY');
  });

  test('sandbox avec seulement le token live → invalide', () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_LIVE_API_KEY: LIVE_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('PAWAPAY_SANDBOX_API_KEY');
  });

  test('migration douce : PAWAPAY_API_KEY seul devient le token du mode courant (sandbox)', async () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(true);
    expect(cfg.token).toBe(SANDBOX_TOKEN);
    expect(cfg.warnings.join(' ')).toContain('PAWAPAY_SANDBOX_API_KEY');

    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_m', status: 'ACCEPTED' }));
    await pawapay.initiateDeposit({ depositId: 'dp_m', montantFcfa: 1000, methode: 'mtn_money', numeroCompte: '+242061111111' });
    const [, opts] = global.fetch.mock.calls[0];
    expect(opts.headers.Authorization).toBe(`Bearer ${SANDBOX_TOKEN}`);
  });

  test('PAWAPAY_API_KEY et le token du mode définis ensemble → invalide (ambigu)', () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: 'sandbox-token-canonique',
      PAWAPAY_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('PAWAPAY_API_KEY');
  });

  test('migration douce : PAYMENT_MODE et PAWAPAY_BASE_URL seuls sont acceptés avec avertissement', () => {
    setEnv({
      PAYMENT_MODE: 'sandbox',
      PAWAPAY_BASE_URL: SANDBOX_BASE_URL,
      PAWAPAY_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(true);
    expect(cfg.mode).toBe('sandbox');
    expect(cfg.baseUrl).toBe(SANDBOX_BASE_URL);
    expect(cfg.warnings.length).toBeGreaterThanOrEqual(3);
    expect(cfg.warnings.join(' ')).toContain('PAYMENT_MODE');
    expect(cfg.warnings.join(' ')).toContain('PAWAPAY_BASE_URL');
    expect(cfg.warnings.join(' ')).not.toContain(SANDBOX_TOKEN);
  });

  test('migration douce : PAYMENT_MODE=test devient mock sans réseau', async () => {
    setEnv({ PAYMENT_MODE: 'test' });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(true);
    expect(cfg.mode).toBe('mock');
    expect(cfg.warnings.join(' ')).toContain('PAWAPAY_MODE');
    const res = await pawapay.initiateDeposit({ depositId: 'dp_t', montantFcfa: 1000, methode: 'mtn_money', numeroCompte: '+242061111111' });
    expect(res.simulated).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('migration douce : live via PAYMENT_MODE + PAWAPAY_API_KEY + PAWAPAY_BASE_URL', async () => {
    setEnv({
      PAYMENT_MODE: 'live',
      PAWAPAY_BASE_URL: LIVE_BASE_URL,
      PAWAPAY_API_KEY: LIVE_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(true);
    expect(cfg.mode).toBe('live');
    expect(cfg.baseUrl).toBe(LIVE_BASE_URL);
    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_l', status: 'ACCEPTED' }));
    await pawapay.initiateDeposit({ depositId: 'dp_l', montantFcfa: 1000, methode: 'mtn_money', numeroCompte: '+242061111111' });
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe(`${LIVE_BASE_URL}/deposits`);
    expect(opts.headers.Authorization).toBe(`Bearer ${LIVE_TOKEN}`);
  });

  test('configuration canonique : aucun avertissement de migration', () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(true);
    expect(cfg.warnings).toEqual([]);
  });

  test('les fichiers de configuration ne contiennent que les noms PawaPay définitifs', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.resolve(__dirname, '..');
    const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
    const render = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
    for (const content of [example, render]) {
      expect(content).not.toMatch(/^\s*#?\s*PAWAPAY_API_KEY\b/m);
      expect(content).not.toMatch(/^\s*#?\s*PAWAPAY_BASE_URL\b/m);
      expect(content).not.toMatch(/^\s*#?\s*PAYMENT_MODE\b/m);
      expect(content).toMatch(/PAWAPAY_MODE/);
      expect(content).toMatch(/PAWAPAY_API_BASE/);
      expect(content).toMatch(/PAWAPAY_SANDBOX_API_KEY/);
      expect(content).toMatch(/PAWAPAY_LIVE_API_KEY/);
      expect(content).toMatch(/PAWAPAY_CALLBACK_PUBLIC_KEY/);
      expect(content).toMatch(/PAWAPAY_WEBHOOK_SECRET/);
    }
    // Aucune vraie clé dans le modèle.
    expect(example).not.toMatch(/sb_secret_[A-Za-z0-9]/);
    expect(example).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{10,}/);
  });

  test('PAWAPAY_MODE et PAYMENT_MODE contradictoires → invalide', () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAYMENT_MODE: 'live' });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('contredisent');
  });

  test('PAYMENT_MODE=live hérité + URL sandbox → invalide (incohérence détectée)', () => {
    setEnv({
      PAYMENT_MODE: 'live',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_LIVE_API_KEY: LIVE_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('incohérente');
  });

  test('PAWAPAY_API_BASE et PAWAPAY_BASE_URL différents → invalide', () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_BASE_URL: LIVE_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    const cfg = loadConfig();
    expect(cfg.valid).toBe(false);
    expect(cfg.errors.join(' ')).toContain('diffèrent');
  });

  test('aucun token n’apparaît dans les logs de configuration', async () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    pawapay.logConfig();
    const summary = describeConfig();
    expect(summary.token_set).toBe(true);
    expect(JSON.stringify(summary)).not.toContain(SANDBOX_TOKEN);
    global.fetch.mockResolvedValueOnce(jsonResponse({ status: 400, code: 'INVALID' }, 400));
    await pawapay.initiateDeposit({ depositId: 'dp_x', montantFcfa: 1000, methode: 'mtn_money', numeroCompte: '+242061111111' });
    expect(loggedText()).not.toContain(SANDBOX_TOKEN);
  });
});

describe('Vérification de signature des callbacks', () => {
  test('signature officielle RFC 9421 (ECDSA P-256) valide', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
      PAWAPAY_CALLBACK_PUBLIC_KEY: pem,
    });

    const rawBody = JSON.stringify({ depositId: 'd1', status: 'COMPLETED' });
    const digest = crypto.createHash('sha256').update(rawBody).digest('base64');
    const contentDigest = `sha256=:${digest}:`;
    const rawParams = '("@method" "@authority" "@path" "content-digest");created=1700000000';
    const base = [
      '"@method": POST',
      '"@authority": golivra-api.onrender.com',
      '"@path": /webhooks/pawapay/deposits',
      `"content-digest": ${contentDigest}`,
      `"@signature-params": ${rawParams}`,
    ].join('\n');
    const signature = crypto.sign('sha256', Buffer.from(base, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });

    const res = verifyCallbackSignature({
      rawBody,
      method: 'POST',
      path: '/webhooks/pawapay/deposits',
      headers: {
        host: 'golivra-api.onrender.com',
        'content-digest': contentDigest,
        'signature-input': `sig1=${rawParams}`,
        signature: `sig1=:${signature.toString('base64')}:`,
      },
    });
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.scheme).toBe('pawapay-rfc9421');
  });

  test('signature officielle invalide → refus', () => {
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
      PAWAPAY_CALLBACK_PUBLIC_KEY: pem,
    });
    const rawBody = JSON.stringify({ depositId: 'd1', status: 'COMPLETED' });
    const digest = crypto.createHash('sha256').update(rawBody).digest('base64');
    const res = verifyCallbackSignature({
      rawBody,
      headers: {
        host: 'golivra-api.onrender.com',
        'content-digest': `sha256=:${digest}:`,
        'signature-input': 'sig1=("@method" "@authority" "@path" "content-digest");created=1',
        signature: `sig1=:${Buffer.alloc(64, 1).toString('base64')}:`,
      },
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('SIGNATURE_INVALIDE');
  });

  test('HMAC legacy optionnel : mauvaise signature → refus', () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
      PAWAPAY_WEBHOOK_SECRET: 'secret-hmac-factice',
    });
    const res = verifyCallbackSignature({
      rawBody: '{"depositId":"d1"}',
      headers: { 'x-pawapay-signature': 'deadbeef' },
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('SIGNATURE_INVALIDE');
  });

  test('sans signature : accepté seulement comme déclencheur (non vérifié)', () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const res = verifyCallbackSignature({ rawBody: '{}', headers: {} });
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(false);
  });
});

describe('Webhook deposit — vérification auprès de PawaPay + idempotence', () => {
  const seed = () => ({
    paiements: [
      {
        id: 'p1',
        commande_id: 'c1',
        utilisateur_id: 'u1',
        montant: 1000,
        methode: 'mtn_money',
        statut: 'en_attente',
        pawapay_deposit_id: 'd1',
        metadata: null,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    commandes: [{ id: 'c1', statut: 'acceptee', expiree_at: null, paiement_limite_at: '2026-12-31T00:00:00.000Z' }],
    pawapay_events: [],
    livraisons: [],
  });

  const payload = {
    depositId: 'd1',
    status: 'COMPLETED',
    metadata: [{ fieldName: 'paiementId', fieldValue: 'p1' }],
  };

  test('sandbox : callback COMPLETED vérifié via GET /deposits/d1 puis validé une seule fois', async () => {
    setEnv({
      PAWAPAY_MODE: 'sandbox',
      PAWAPAY_API_BASE: SANDBOX_BASE_URL,
      PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
    });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValue(
      jsonResponse({
        status: 'FOUND',
        data: { depositId: 'd1', status: 'COMPLETED', amount: '1000.00', currency: 'XAF' },
      }),
    );

    const rawBody = JSON.stringify(payload);
    const first = await depositWebhook.handle(db, payload, { rawBody, headers: {} });
    expect(first.ok).toBe(true);
    expect(first.paiement.statut).toBe('valide');
    expect(db.__table('paiements')[0].statut).toBe('valide');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe(`${SANDBOX_BASE_URL}/deposits/d1`);
    expect(opts.method).toBe('GET');
    expect(opts.headers.Authorization).toBe(`Bearer ${SANDBOX_TOKEN}`);
    expect(db.__table('pawapay_events')).toHaveLength(1);

    // Deuxième réception du même callback → idempotent, aucun nouvel appel.
    const second = await depositWebhook.handle(db, payload, { rawBody, headers: {} });
    expect(second.dejaTraite).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(db.__table('pawapay_events')).toHaveLength(1);
    expect(loggedText()).not.toContain(SANDBOX_TOKEN);
  });

  test('callback COMPLETED mais montant distant différent → refusé, paiement inchangé', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'COMPLETED', amount: '500.00', currency: 'XAF' }),
    );
    const res = await depositWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('MONTANT_INVALIDE');
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
    expect(db.__table('pawapay_events')).toHaveLength(0);
  });

  test('callback COMPLETED mais devise distante différente → refusé', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'COMPLETED', amount: '1000', currency: 'USD' }),
    );
    const res = await depositWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('DEVISE_INVALIDE');
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
  });

  test('callback COMPLETED mais identifiant distant différent → refusé', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'autre', status: 'COMPLETED', amount: '1000', currency: 'XAF' }),
    );
    const res = await depositWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('IDENTIFIANT_INVALIDE');
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
  });

  test('callback COMPLETED mais statut distant FAILED → paiement marqué échoué (pas validé)', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'FAILED', amount: '1000', currency: 'XAF' }),
    );
    const res = await depositWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(true);
    expect(res.echec).toBe(true);
    expect(db.__table('paiements')[0].statut).toBe('echoue');
  });

  test('sandbox : statut PawaPay indisponible → callback refusé, aucun événement journalisé', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(jsonResponse({ status: 503 }, 503));
    const res = await depositWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(false);
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
    expect(db.__table('pawapay_events')).toHaveLength(0);
  });

  test('mode mock : callback ignoré, aucun appel réseau', async () => {
    setEnv({ PAWAPAY_MODE: 'mock' });
    const db = createFakeDb(seed());
    const res = await depositWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ignored).toBe('mode_mock');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
  });

  test('les trois routes de callbacks existent et répondent 200 en mode mock', async () => {
    setEnv({ PAWAPAY_MODE: 'mock' });
    const db = createFakeDb(seed());
    getDb.mockReturnValue(db);
    const app = express();
    app.use('/webhooks/pawapay', require('../payments/routes/pawapay-webhook.routes'));

    for (const path of ['/webhooks/pawapay/deposits', '/webhooks/pawapay/payments', '/webhooks/pawapay/refunds']) {
      const res = await request(app).post(path).send({ depositId: 'x', payoutId: 'y', refundId: 'z' });
      expect(res.status).toBe(200);
      expect(res.body.ignored).toBe('mode_mock');
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('Webhook payout — vérification auprès de PawaPay + idempotence', () => {
  const seed = () => ({
    withdrawals: [
      {
        id: 'w1',
        portefeuille_id: 'pf1',
        utilisateur_id: 'u1',
        montant: 2000,
        devise: 'XAF',
        methode: 'mtn_money',
        numero_compte: '+242061111111',
        statut: 'en_traitement',
        tentatives: 1,
        payout_id: 'pw1',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    pawapay_payouts: [
      {
        id: 'pp1',
        withdrawal_id: 'w1',
        payout_id: 'pw1',
        statut: 'soumis',
        montant: 2000,
        devise: 'XAF',
        methode: 'mtn_money',
        numero_compte: '+242061111111',
        pays: 'CG',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    portefeuilles: [],
    paiements: [],
    pawapay_events: [],
  });

  const payload = {
    payoutId: 'pw1',
    status: 'FAILED',
    metadata: [{ fieldName: 'withdrawalId', fieldValue: 'w1' }],
  };

  test('sandbox : montant distant différent → payout non modifié', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ payoutId: 'pw1', status: 'FAILED', amount: '999', currency: 'XAF' }),
    );
    const res = await payoutWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('MONTANT_INVALIDE');
    expect(db.__table('withdrawals')[0].statut).toBe('en_traitement');
    expect(db.__table('pawapay_events')).toHaveLength(0);
  });

  test('sandbox : statut FAILED vérifié → retrait échoué, puis idempotent au 2e callback', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValue(
      jsonResponse({ status: 'FOUND', data: { payoutId: 'pw1', status: 'FAILED', amount: '2000.00', currency: 'XAF' } }),
    );
    const rawBody = JSON.stringify(payload);
    const first = await payoutWebhook.handle(db, payload, { rawBody, headers: {} });
    expect(first.ok).toBe(true);
    expect(db.__table('withdrawals')[0].statut).toBe('echoue');
    expect(db.__table('pawapay_payouts')[0].statut).toBe('echoue');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url] = global.fetch.mock.calls[0];
    expect(url).toBe(`${SANDBOX_BASE_URL}/payouts/pw1`);

    const second = await payoutWebhook.handle(db, payload, { rawBody, headers: {} });
    expect(second.dejaTraite).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('mode mock : callback payout ignoré, aucun appel réseau', async () => {
    setEnv({ PAWAPAY_MODE: 'mock' });
    const db = createFakeDb(seed());
    const res = await payoutWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ignored).toBe('mode_mock');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('Webhook refund — vérification auprès de PawaPay + idempotence', () => {
  const seed = () => ({
    paiements: [
      {
        id: 'p1',
        commande_id: 'c1',
        utilisateur_id: 'u1',
        montant: 1000,
        methode: 'mtn_money',
        statut: 'valide',
        pawapay_deposit_id: 'd1',
        metadata: null,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    pawapay_events: [],
  });

  const payload = {
    refundId: 'rf1',
    status: 'COMPLETED',
    metadata: [{ fieldName: 'commandeId', fieldValue: 'c1' }],
  };

  test('callback COMPLETED mais statut distant FAILED → remboursement non validé', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ refundId: 'rf1', status: 'FAILED', amount: '1000', currency: 'XAF' }),
    );
    const res = await refundWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(true);
    expect(res.refundEchoue).toBe(true);
    expect(db.__table('paiements')[0].statut).toBe('valide');
  });

  test('sandbox : refund COMPLETED vérifié → paiement remboursé, puis idempotent', async () => {
    setEnv({ PAWAPAY_MODE: 'sandbox', PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN });
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValue(
      jsonResponse({ status: 'FOUND', data: { refundId: 'rf1', status: 'COMPLETED', amount: '1000.00', currency: 'XAF' } }),
    );
    const rawBody = JSON.stringify(payload);
    const first = await refundWebhook.handle(db, payload, { rawBody, headers: {} });
    expect(first.ok).toBe(true);
    expect(db.__table('paiements')[0].statut).toBe('rembourse');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url] = global.fetch.mock.calls[0];
    expect(url).toBe(`${SANDBOX_BASE_URL}/refunds/rf1`);

    const second = await refundWebhook.handle(db, payload, { rawBody, headers: {} });
    expect(second.dejaRembourse || second.dejaTraite).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('mode mock : callback refund ignoré, aucun appel réseau', async () => {
    setEnv({ PAWAPAY_MODE: 'mock' });
    const db = createFakeDb(seed());
    const res = await refundWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ignored).toBe('mode_mock');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
