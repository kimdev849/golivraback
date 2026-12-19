/**
 * Tests du parcours paiement : détection opérateur, correspondants PawaPay,
 * dépôt automatique, numéros sandbox officiels, callbacks ACCEPTED / SUBMITTED
 * / COMPLETED / FAILED et idempotence.
 *
 * Aucun appel réseau réel : fetch est mocké. Aucune clé réelle.
 */

jest.mock('../config/db', () => ({ getDb: jest.fn() }));
jest.mock('../payments/services/escrow.service', () => ({
  hold: jest.fn(async () => ({ escrows: [], totalBloqueFcfa: 0 })),
  refundAllForCommande: jest.fn(async () => []),
}));
jest.mock('../services/order-notify.service', () => ({
  notifyPaymentConfirmed: jest.fn(async () => {}),
}));

const { detectOperatorFromPhone } = require('../utils/operator-detection');
const { normalizePaymentRequest } = require('../payments/dto/payment.dto');
const { normalizeWithdrawalRequest } = require('../payments/dto/payout.dto');
const { isSuccessStatus, isFailedStatus, isProcessingStatus } = require('../payments/dto/webhook.dto');
const { SANDBOX_BASE_URL } = require('../payments/config/pawapay.config');
const pawapay = require('../payments/services/pawapay.service');
const sandbox = require('../payments/services/pawapay-sandbox.service');
const paymentService = require('../payments/services/payment.service');
const depositWebhook = require('../payments/webhooks/pawapay-deposit.webhook');
const payoutWebhook = require('../payments/webhooks/pawapay-payout.webhook');
const refundWebhook = require('../payments/webhooks/pawapay-refund.webhook');
const { createFakeDb } = require('./helpers/fake-db');

const ENV_KEYS = [
  'PAWAPAY_MODE',
  'PAWAPAY_API_BASE',
  'PAWAPAY_SANDBOX_API_KEY',
  'PAWAPAY_LIVE_API_KEY',
  'PAWAPAY_API_KEY',
  'PAWAPAY_WEBHOOK_SECRET',
  'PAWAPAY_CALLBACK_PUBLIC_KEY',
];
const SANDBOX_TOKEN = 'sandbox-token-factice-000';
const FUTURE = new Date(Date.now() + 10 * 60 * 1000).toISOString();

function setEnv(vars = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) process.env[key] = value;
}

function setSandboxEnv() {
  setEnv({
    PAWAPAY_MODE: 'sandbox',
    PAWAPAY_API_BASE: SANDBOX_BASE_URL,
    PAWAPAY_SANDBOX_API_KEY: SANDBOX_TOKEN,
  });
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

let spies;

beforeEach(() => {
  setEnv({});
  global.fetch = jest.fn();
  spies = {
    log: jest.spyOn(console, 'log').mockImplementation(() => {}),
    warn: jest.spyOn(console, 'warn').mockImplementation(() => {}),
    error: jest.spyOn(console, 'error').mockImplementation(() => {}),
  };
  sandbox.clearScenario({ all: true });
});

afterEach(() => {
  spies.log.mockRestore();
  spies.warn.mockRestore();
  spies.error.mockRestore();
  delete global.fetch;
});

// ── 1. Détection opérateur ──────────────────────────────────────────────────
describe('Détection automatique de l’opérateur (24206 / 24205)', () => {
  test.each([
    ['+242063456789', 'mtn_money'],
    ['242063456789', 'mtn_money'],
    ['063456789', 'mtn_money'],
    ['+242 06 345 67 89', 'mtn_money'],
    ['+242053456789', 'airtel_money'],
    ['242053456789', 'airtel_money'],
    ['053456789', 'airtel_money'],
  ])('%s → %s', (phone, expected) => {
    expect(detectOperatorFromPhone(phone)).toBe(expected);
  });

  test.each(['+242091234567', '+242011111111', '+24206999999', '', null, 'inconnu'])(
    'numéro non reconnu : %s → null',
    (phone) => {
      expect(detectOperatorFromPhone(phone)).toBeNull();
    },
  );

  test('normalizePaymentRequest déduit l’opérateur du numéro et ne retombe plus sur Airtel', () => {
    expect(normalizePaymentRequest({ numero_compte: '+242063456789' }).methode).toBe('mtn_money');
    expect(normalizePaymentRequest({ provider: 'airtel', numero_compte: '+242063456789' }).methode).toBe('mtn_money');
    expect(normalizePaymentRequest({ provider: 'mtn', numero_compte: '+242053456789' }).methode).toBe('airtel_money');
    expect(normalizePaymentRequest({ provider: 'mtn' }).methode).toBe('mtn_money');
    expect(normalizePaymentRequest({}).methode).toBeNull();
    expect(normalizePaymentRequest({ numero_compte: '+242011111111' }).methode).toBeNull();
  });

  test('normalizeWithdrawalRequest déduit la méthode depuis le numéro si absente', () => {
    expect(normalizeWithdrawalRequest({ montant: 1000, numero_compte: '+242063456789' }).methode).toBe('mtn_money');
    expect(normalizeWithdrawalRequest({ montant: 1000, numero_compte: '+242053456789' }).methode).toBe('airtel_money');
    // Méthode explicite conservée (y compris virement).
    expect(normalizeWithdrawalRequest({ montant: 1000, methode: 'virement_bancaire', numero_compte: '+242063456789' }).methode).toBe('virement_bancaire');
  });
});

// ── 2. Correspondants PawaPay ───────────────────────────────────────────────
describe('Correspondants PawaPay officiels Congo', () => {
  test('countryToCorrespondent renvoie MTN_MOMO_COG et AIRTEL_COG', () => {
    expect(pawapay.countryToCorrespondent('CG', 'mtn_money')).toBe('MTN_MOMO_COG');
    expect(pawapay.countryToCorrespondent('CG', 'airtel_money')).toBe('AIRTEL_COG');
    expect(pawapay.countryToCorrespondent('CG', 'inconnu')).toBeNull();
  });

  test('initiateDeposit envoie le bon correspondant et le token sandbox', async () => {
    setSandboxEnv();
    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_1', status: 'ACCEPTED' }));
    const res = await pawapay.initiateDeposit({
      depositId: 'dp_1',
      montantFcfa: 1500,
      methode: 'airtel_money',
      numeroCompte: '+242053456789',
    });
    expect(res.ok).toBe(true);
    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe(`${SANDBOX_BASE_URL}/deposits`);
    const body = JSON.parse(opts.body);
    expect(body.correspondent).toBe('AIRTEL_COG');
    expect(body.payer.address.value).toBe('+242053456789');
    expect(opts.headers.Authorization).toBe(`Bearer ${SANDBOX_TOKEN}`);
  });
});

// ── 3. Scénarios sandbox officiels ──────────────────────────────────────────
describe('Sandbox PawaPay — numéros de test officiels', () => {
  test('un numéro de test officiel du compte est conservé tel quel (pas de swap)', () => {
    setSandboxEnv();
    const mtn = sandbox.resolvePhoneForRequest({
      utilisateurId: 'u1',
      numeroCompte: '+242063456789',
      operateur: 'mtn_money',
    });
    expect(mtn.mode).toBe('sandbox');
    expect(mtn.numeroCompte).toBe('+242063456789');
    expect(mtn.operateur).toBe('MTN_COG');
    expect(mtn.methode).toBe('mtn_money');
    expect(mtn.scenario).toBe('success');

    const submitted = sandbox.resolvePhoneForRequest({
      utilisateurId: 'u1',
      numeroCompte: '+242053456129',
      operateur: 'airtel_money',
    });
    expect(submitted.numeroCompte).toBe('+242053456129');
    expect(submitted.statutAttendu).toBe('SUBMITTED');
  });

  test('un numéro ordinaire est remplacé par le numéro de test (succès par défaut)', () => {
    setSandboxEnv();
    const r = sandbox.resolvePhoneForRequest({
      utilisateurId: 'u1',
      numeroCompte: '+242061111111',
      operateur: 'mtn_money',
    });
    expect(r.numeroCompte).toBe('+242063456789');
    expect(r.scenario).toBe('success');
    expect(r.operateur).toBe('MTN_COG');
  });

  test('un scénario admin épinglé reste prioritaire', () => {
    setSandboxEnv();
    sandbox.setScenario({ scope: 'user', operateur: 'MTN_MOMO_COG', utilisateurId: 'u1', scenario: 'solde_insuffisant' });
    const r = sandbox.resolvePhoneForRequest({
      utilisateurId: 'u1',
      numeroCompte: '+242063456789',
      operateur: 'mtn_money',
    });
    expect(r.scenario).toBe('solde_insuffisant');
    expect(r.numeroCompte).toBe('+242063456049');
  });

  test('la table sandbox utilise SUBMITTED pour le numéro 129 et inclut 119', () => {
    for (const op of ['MTN_COG', 'AIRTEL_COG']) {
      const reachable = sandbox.isOfficialTestMsisdn(op, op === 'MTN_COG' ? '+242063456129' : '+242053456129');
      const otherError = sandbox.isOfficialTestMsisdn(op, op === 'MTN_COG' ? '+242063456119' : '+242053456119');
      expect(reachable).toBe(true);
      expect(otherError).toBe(true);
      const entry = sandbox.findOfficialScenarioByMsisdn(op, op === 'MTN_COG' ? '+242063456129' : '+242053456129');
      expect(entry.def.statutAttendu).toBe('SUBMITTED');
    }
  });
});

// ── 4. Dépôt automatique depuis la commande ─────────────────────────────────
describe('Dépôt automatique après acceptation de la commande', () => {
  const seed = (overrides = {}) => ({
    commandes: [
      {
        id: 'c1',
        client_id: 'u1',
        total: 1000,
        methode_paiement: 'airtel_money', // valeur erronée volontaire : le téléphone fait foi
        statut: 'acceptee',
        paiement_limite_at: FUTURE,
        ...overrides.commande,
      },
    ],
    sous_commandes: [{ id: 'sc1', commande_id: 'c1', total: 1000, statut: 'acceptee' }],
    paiements: [
      {
        id: 'p1',
        commande_id: 'c1',
        utilisateur_id: 'u1',
        montant: 1000,
        methode: 'airtel_money',
        statut: 'en_attente',
        pawapay_deposit_id: null,
        metadata: {},
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    utilisateurs: [{ id: 'u1', telephone: overrides.telephone ?? '+242063456789' }],
    livraisons: [],
  });

  test('compte MTN (24206…) : dépôt automatique initié sur MTN_MOMO_COG avec le bon numéro', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_auto', status: 'ACCEPTED' }));

    const res = await paymentService.autoInitiatePaymentIfReady(db, 'c1');
    expect(res.initie).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);

    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toBe(`${SANDBOX_BASE_URL}/deposits`);
    const body = JSON.parse(opts.body);
    expect(body.correspondent).toBe('MTN_MOMO_COG');
    expect(body.payer.address.value).toBe('+242063456789');
    expect(body.amount).toBe('1000.00');

    const paiement = db.__table('paiements')[0];
    expect(paiement.methode).toBe('mtn_money');
    expect(paiement.pawapay_deposit_id).toBeTruthy();
    expect(paiement.statut).toBe('en_attente');
  });

  test('compte Airtel (24205…) avec un numéro ordinaire : swap sandbox Airtel', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed({ telephone: '+242051111111' }));
    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_auto', status: 'ACCEPTED' }));

    const res = await paymentService.autoInitiatePaymentIfReady(db, 'c1');
    expect(res.initie).toBe(true);
    const [, opts] = global.fetch.mock.calls[0];
    const body = JSON.parse(opts.body);
    expect(body.correspondent).toBe('AIRTEL_COG');
    expect(body.payer.address.value).toBe('+242053456789');
    expect(db.__table('paiements')[0].methode).toBe('airtel_money');
  });

  test('opérateur non reconnu (numéro hors 06/05, aucune méthode) : aucun dépôt, aucune requête réseau', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed({ telephone: '+242011111111', commande: { methode_paiement: null } }));
    const res = await paymentService.autoInitiatePaymentIfReady(db, 'c1');
    expect(res.initie).toBe(false);
    expect(res.raison).toBe('operateur_non_reconnu');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('initiate refuse un opérateur non reconnu (400) au lieu de retomber sur Airtel', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed({ telephone: '+242011111111', commande: { methode_paiement: null } }));
    await expect(
      paymentService.initiate(db, 'c1', 'u1', {}),
    ).rejects.toMatchObject({ status: 400 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('initiate manuel : le numéro fourni prime sur le provider erroné', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed({ telephone: '+242051111111' }));
    global.fetch.mockResolvedValueOnce(jsonResponse({ depositId: 'dp_m', status: 'ACCEPTED' }));
    const res = await paymentService.initiate(db, 'c1', 'u1', {
      provider: 'airtel', // erroné : le numéro est MTN
      numero_compte: '+242063456789',
    });
    expect(res.paiement.methode).toBe('mtn_money');
    const [, opts] = global.fetch.mock.calls[0];
    const body = JSON.parse(opts.body);
    expect(body.correspondent).toBe('MTN_MOMO_COG');
    expect(body.payer.address.value).toBe('+242063456789');
  });
});

// ── 5. Statuts webhook ──────────────────────────────────────────────────────
describe('Statuts PawaPay : ACCEPTED et SUBMITTED ne sont jamais des succès', () => {
  test('isSuccessStatus / isFailedStatus / isProcessingStatus', () => {
    expect(isSuccessStatus('COMPLETED')).toBe(true);
    expect(isSuccessStatus('ACCEPTED')).toBe(false);
    expect(isSuccessStatus('SUBMITTED')).toBe(false);
    expect(isSuccessStatus('PENDING')).toBe(false);
    expect(isFailedStatus('FAILED')).toBe(true);
    expect(isFailedStatus('SUBMITTED')).toBe(false);
    expect(isProcessingStatus('ACCEPTED')).toBe(true);
    expect(isProcessingStatus('SUBMITTED')).toBe(true);
  });
});

describe('Webhook deposit — SUBMITTED / ACCEPTED puis COMPLETED ou FAILED', () => {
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
    commandes: [{ id: 'c1', statut: 'acceptee', expiree_at: null, paiement_limite_at: FUTURE }],
    pawapay_events: [],
    livraisons: [],
  });

  const payload = (status) => ({
    depositId: 'd1',
    status,
    metadata: [{ fieldName: 'paiementId', fieldValue: 'p1' }],
  });

  test('callback SUBMITTED (statut distant SUBMITTED) : paiement en_attente, aucun événement journalisé', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ status: 'FOUND', data: { depositId: 'd1', status: 'SUBMITTED', amount: '1000.00', currency: 'XAF' } }),
    );
    const res = await depositWebhook.handle(db, payload('SUBMITTED'), { rawBody: JSON.stringify(payload('SUBMITTED')), headers: {} });
    expect(res.ok).toBe(true);
    expect(res.ignored).toBe('statut_non_terminal');
    expect(res.terminal).toBe(false);
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
    expect(db.__table('pawapay_events')).toHaveLength(0);
  });

  test('ACCEPTED (même si le callback dit COMPLETED) : jamais validé', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ status: 'FOUND', data: { depositId: 'd1', status: 'ACCEPTED', amount: '1000.00', currency: 'XAF' } }),
    );
    const res = await depositWebhook.handle(db, payload('COMPLETED'), { rawBody: JSON.stringify(payload('COMPLETED')), headers: {} });
    expect(res.ok).toBe(true);
    expect(res.ignored).toBe('statut_non_terminal');
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
    expect(db.__table('pawapay_events')).toHaveLength(0);
  });

  test('SUBMITTED puis COMPLETED : le COMPLETED est bien traité et valide le paiement', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed());

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'SUBMITTED', amount: '1000.00', currency: 'XAF' }),
    );
    const first = await depositWebhook.handle(db, payload('SUBMITTED'), { rawBody: JSON.stringify(payload('SUBMITTED')), headers: {} });
    expect(first.ignored).toBe('statut_non_terminal');
    expect(db.__table('paiements')[0].statut).toBe('en_attente');
    expect(db.__table('pawapay_events')).toHaveLength(0);

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'COMPLETED', amount: '1000.00', currency: 'XAF' }),
    );
    const second = await depositWebhook.handle(db, payload('COMPLETED'), { rawBody: JSON.stringify(payload('COMPLETED')), headers: {} });
    expect(second.ok).toBe(true);
    expect(second.paiement.statut).toBe('valide');
    expect(db.__table('paiements')[0].statut).toBe('valide');
    expect(db.__table('pawapay_events')).toHaveLength(1);
    expect(db.__table('pawapay_events')[0].status).toBe('COMPLETED');
    // Le délai de paiement est effacé, la commande reste acceptee.
    const cmd = db.__table('commandes')[0];
    expect(cmd.paiement_limite_at).toBeNull();
    expect(cmd.statut).toBe('acceptee');

    // Rejeu du callback COMPLETED : idempotent.
    const third = await depositWebhook.handle(db, payload('COMPLETED'), { rawBody: JSON.stringify(payload('COMPLETED')), headers: {} });
    expect(third.dejaTraite).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('SUBMITTED puis FAILED : le FAILED est bien traité et marque le paiement échoué', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed());

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'SUBMITTED', amount: '1000.00', currency: 'XAF' }),
    );
    const first = await depositWebhook.handle(db, payload('SUBMITTED'), { rawBody: JSON.stringify(payload('SUBMITTED')), headers: {} });
    expect(first.ignored).toBe('statut_non_terminal');
    expect(db.__table('pawapay_events')).toHaveLength(0);

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'FAILED', amount: '1000.00', currency: 'XAF' }),
    );
    const second = await depositWebhook.handle(db, payload('FAILED'), { rawBody: JSON.stringify(payload('FAILED')), headers: {} });
    expect(second.ok).toBe(true);
    expect(second.echec).toBe(true);
    expect(db.__table('paiements')[0].statut).toBe('echoue');
    expect(db.__table('pawapay_events')).toHaveLength(1);
    expect(db.__table('pawapay_events')[0].status).toBe('FAILED');
  });

  test('COMPLETED puis FAILED : le premier statut terminal reste acquis (idempotence)', async () => {
    setSandboxEnv();
    const db = createFakeDb(seed());
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'COMPLETED', amount: '1000.00', currency: 'XAF' }),
    );
    await depositWebhook.handle(db, payload('COMPLETED'), { rawBody: JSON.stringify(payload('COMPLETED')), headers: {} });
    expect(db.__table('paiements')[0].statut).toBe('valide');

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ depositId: 'd1', status: 'FAILED', amount: '1000.00', currency: 'XAF' }),
    );
    const res = await depositWebhook.handle(db, payload('FAILED'), { rawBody: JSON.stringify(payload('FAILED')), headers: {} });
    expect(res.dejaTraite).toBe(true);
    expect(db.__table('paiements')[0].statut).toBe('valide');
    expect(db.__table('pawapay_events')).toHaveLength(1);
  });
});

describe('Webhook payout / refund — statuts non terminaux', () => {
  const payoutSeed = () => ({
    withdrawals: [
      {
        id: 'w1',
        portefeuille_id: 'pf1',
        utilisateur_id: 'u1',
        montant: 2000,
        devise: 'XAF',
        methode: 'mtn_money',
        numero_compte: '+242063456789',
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
        numero_compte: '+242063456789',
        pays: 'CG',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    portefeuilles: [],
    paiements: [],
    pawapay_events: [],
  });

  const payoutPayload = (status) => ({
    payoutId: 'pw1',
    status,
    metadata: [{ fieldName: 'withdrawalId', fieldValue: 'w1' }],
  });

  test('payout ACCEPTED puis FAILED : le FAILED est traité, le payout n’est pas marqué réussi', async () => {
    setSandboxEnv();
    const db = createFakeDb(payoutSeed());

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ payoutId: 'pw1', status: 'ACCEPTED', amount: '2000.00', currency: 'XAF' }),
    );
    const first = await payoutWebhook.handle(db, payoutPayload('ACCEPTED'), {
      rawBody: JSON.stringify(payoutPayload('ACCEPTED')),
      headers: {},
    });
    expect(first.ok).toBe(true);
    expect(first.processing).toBe(true);
    expect(db.__table('withdrawals')[0].statut).toBe('en_traitement');
    expect(db.__table('pawapay_events')).toHaveLength(0);

    global.fetch.mockResolvedValueOnce(
      jsonResponse({ payoutId: 'pw1', status: 'FAILED', amount: '2000.00', currency: 'XAF' }),
    );
    const second = await payoutWebhook.handle(db, payoutPayload('FAILED'), {
      rawBody: JSON.stringify(payoutPayload('FAILED')),
      headers: {},
    });
    expect(second.ok).toBe(true);
    expect(db.__table('withdrawals')[0].statut).toBe('echoue');
    expect(db.__table('pawapay_payouts')[0].statut).toBe('echoue');
    expect(db.__table('pawapay_events')).toHaveLength(1);
    expect(db.__table('pawapay_events')[0].status).toBe('FAILED');
  });

  test('refund ACCEPTED : non validé, aucun événement journalisé', async () => {
    setSandboxEnv();
    const db = createFakeDb({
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
    const payload = { refundId: 'rf1', status: 'ACCEPTED', metadata: [{ fieldName: 'commandeId', fieldValue: 'c1' }] };
    global.fetch.mockResolvedValueOnce(
      jsonResponse({ refundId: 'rf1', status: 'ACCEPTED', amount: '1000.00', currency: 'XAF' }),
    );
    const res = await refundWebhook.handle(db, payload, { rawBody: JSON.stringify(payload), headers: {} });
    expect(res.ok).toBe(true);
    expect(res.ignored).toBe('statut_non_terminal');
    expect(db.__table('paiements')[0].statut).toBe('valide');
    expect(db.__table('pawapay_events')).toHaveLength(0);
  });
});
