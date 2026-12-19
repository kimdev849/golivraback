/**
 * Service — PawaPay API client
 * Client HTTP minimal pour les opérations deposit / payout / refund / statut.
 *
 * Modes (cf. payments/config/pawapay.config.js) :
 *   - mock    : aucun appel réseau, réponse simulée locale.
 *   - sandbox : https://api.sandbox.pawapay.io + PAWAPAY_SANDBOX_API_KEY.
 *   - live    : https://api.pawapay.io + PAWAPAY_LIVE_API_KEY.
 *
 * Auth sortante : Authorization: Bearer <token du mode courant>.
 * Les tokens et secrets ne sont jamais journalisés ni renvoyés.
 */

const { info: logInfo, warn: logWarn, error: logError } = require('../../utils/logger');
const { loadConfig, describeConfig } = require('../config/pawapay.config');
const { unwrapStatusPayload } = require('../dto/webhook.dto');

function getConfig() {
  return loadConfig();
}

function getMode() {
  return getConfig().mode;
}

/** Vrai uniquement en mode live (jamais déduit de la présence d'une clé). */
function isLive() {
  return getMode() === 'live';
}

function isSandbox() {
  return getMode() === 'sandbox';
}

function isMock() {
  return getMode() === 'mock';
}

function countryToCorrespondent(country, provider) {
  const c = String(country || 'CG').toUpperCase();
  const p = String(provider || '').toLowerCase();
  if (c === 'CG') {
    // Codes correspondants officiels PawaPay (docs v2 /deposits /payouts).
    if (p.includes('mtn')) return 'MTN_MOMO_COG';
    if (p.includes('airtel')) return 'AIRTEL_COG';
  }
  return null;
}

function providerToType(methode) {
  if (methode === 'mtn_money') return 'MTN';
  if (methode === 'airtel_money') return 'AIRTEL';
  return 'MM';
}

function configError(cfg) {
  // Message sûr : noms de variables et URLs uniquement, jamais de token.
  const err = new Error(`Configuration PawaPay invalide (${cfg.errors.join(' ')}).`);
  err.code = 'PAWAPAY_CONFIG_INVALIDE';
  err.status = 500;
  return err;
}

async function httpJson(path, body, { method = 'POST' } = {}) {
  const cfg = loadConfig();

  if (cfg.mode === 'mock') {
    // Aucun réseau en mode mock.
    return { ok: false, simulated: true, reason: 'mode_mock', path, body };
  }

  if (!cfg.valid) {
    logError({ msg: 'pawapay_config_invalide', mode: cfg.mode, errors: cfg.errors });
    throw configError(cfg);
  }

  const url = `${cfg.baseUrl}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }
  if (!res.ok) {
    // On ne journalise ni les en-têtes ni le token. Le corps d'erreur PawaPay
    // est un code/message métier (pas un secret).
    logError({
      msg: 'pawapay_http_error',
      mode: cfg.mode,
      host: new URL(cfg.baseUrl).host,
      path,
      status: res.status,
      code: json?.code || json?.errorCode || null,
    });
    const err = new Error(`PawaPay ${res.status}`);
    err.status = res.status;
    err.code = json?.code || json?.errorCode || 'PAWAPAY_HTTP_ERROR';
    err.body = json;
    throw err;
  }
  return json;
}

/**
 * Initie un deposit (paiement client).
 *
 * En mode sandbox, `numeroCompte` peut être swappé automatiquement par le
 * scénario actif (cf. pawapay-sandbox.service). En mode live, le vrai numéro
 * est toujours utilisé.
 */
async function initiateDeposit({ depositId, montantFcfa, currency = 'XAF', methode, numeroCompte, pays = 'CG', metadata = [], sandboxContext = null }) {
  const cfg = loadConfig();
  if (cfg.mode === 'mock') {
    return { ok: true, simulated: true, data: null, sandbox: null };
  }

  const sandboxResolution =
    cfg.mode === 'sandbox' ? resolveSandboxPhone(sandboxContext, numeroCompte, methode) : null;
  const finalPhone = sandboxResolution?.numeroCompte || numeroCompte;
  const finalMethode = sandboxResolution?.methode || methode;
  const finalPays = sandboxResolution?.pays || pays;

  const payload = {
    depositId,
    amount: String(Number(montantFcfa).toFixed(2)),
    currency: String(currency || 'XAF').toUpperCase(),
    correspondent: countryToCorrespondent(finalPays, finalMethode),
    payer: {
      type: 'MSISDN',
      address: { value: normalizePhone(finalPhone) },
    },
    customerMessage: 'GoLivra',
    clientReferenceId: depositId,
    metadata: appendSandboxMetadata(metadata, sandboxResolution),
  };
  try {
    const json = await httpJson('/deposits', payload);
    return { ok: true, simulated: false, data: json, sandbox: sandboxResolution };
  } catch (err) {
    return { ok: false, simulated: false, error: err.message, code: err.code || null, sandbox: sandboxResolution };
  }
}

/**
 * Initie un payout (retrait vers Mobile Money).
 * Même logique sandbox que initiateDeposit.
 */
async function initiatePayout({ payoutId, montantFcfa, currency = 'XAF', methode, numeroCompte, pays = 'CG', nomBeneficiaire, metadata = [], sandboxContext = null }) {
  const cfg = loadConfig();
  if (cfg.mode === 'mock') {
    return { ok: true, simulated: true, data: null, sandbox: null };
  }

  const sandboxResolution =
    cfg.mode === 'sandbox' ? resolveSandboxPhone(sandboxContext, numeroCompte, methode) : null;
  const finalPhone = sandboxResolution?.numeroCompte || numeroCompte;
  const finalMethode = sandboxResolution?.methode || methode;
  const finalPays = sandboxResolution?.pays || pays;

  const payload = {
    payoutId,
    amount: String(Number(montantFcfa).toFixed(2)),
    currency: String(currency || 'XAF').toUpperCase(),
    correspondent: countryToCorrespondent(finalPays, finalMethode),
    recipient: {
      type: 'MSISDN',
      address: { value: normalizePhone(finalPhone) },
    },
    customerMessage: 'GoLivra retrait',
    clientReferenceId: payoutId,
    metadata: appendSandboxMetadata(metadata, sandboxResolution),
    ...(nomBeneficiaire ? { recipientName: nomBeneficiaire } : {}),
  };
  try {
    const json = await httpJson('/payouts', payload);
    return { ok: true, simulated: false, data: json, sandbox: sandboxResolution };
  } catch (err) {
    return { ok: false, simulated: false, error: err.message, code: err.code || null, sandbox: sandboxResolution };
  }
}

/**
 * Initie un remboursement (refund) d'un dépôt PawaPay.
 */
async function initiateRefund({ refundId, depositId, montantFcfa, motif = null, metadata = [] }) {
  if (!depositId) return { ok: false, simulated: false, error: 'deposit_id_manquant' };
  const cfg = loadConfig();
  if (cfg.mode === 'mock') {
    return { ok: true, simulated: true, data: null };
  }
  const payload = {
    refundId,
    depositId,
    amount: String(Number(montantFcfa).toFixed(2)),
    currency: 'XAF',
    reason: String(motif || 'Commande non confirmée par le commerce').slice(0, 60),
    metadata: metadata || [],
  };
  try {
    const json = await httpJson(`/deposits/${encodeURIComponent(depositId)}/refunds`, payload);
    return { ok: true, simulated: false, data: json };
  } catch (err) {
    return { ok: false, simulated: false, error: err.message, code: err.code || null };
  }
}

/**
 * Statut d'un dépôt auprès de PawaPay (GET /deposits/{depositId}).
 * Sert à vérifier un callback avant de valider un paiement.
 * En mode mock : aucun réseau, réponse non vérifiée.
 */
async function getDepositStatus(depositId) {
  const cfg = loadConfig();
  if (cfg.mode === 'mock') {
    return { ok: false, simulated: true, code: 'MODE_MOCK', error: 'mode_mock' };
  }
  if (!depositId) return { ok: false, simulated: false, code: 'IDENTIFIANT_MANQUANT', error: 'deposit_id_manquant' };
  try {
    const json = await httpJson(`/deposits/${encodeURIComponent(depositId)}`, null, { method: 'GET' });
    return { ok: true, simulated: false, data: unwrapStatusPayload(json) };
  } catch (err) {
    return { ok: false, simulated: false, code: err.code || 'STATUT_INDISPONIBLE', error: err.message };
  }
}

/** Statut d'un payout (GET /payouts/{payoutId}). */
async function getPayoutStatus(payoutId) {
  const cfg = loadConfig();
  if (cfg.mode === 'mock') {
    return { ok: true, simulated: true, data: { payoutId, status: 'COMPLETED' } };
  }
  if (!payoutId) return { ok: false, simulated: false, code: 'IDENTIFIANT_MANQUANT', error: 'payout_id_manquant' };
  try {
    const json = await httpJson(`/payouts/${encodeURIComponent(payoutId)}`, null, { method: 'GET' });
    return { ok: true, simulated: false, data: unwrapStatusPayload(json) };
  } catch (err) {
    return { ok: false, simulated: false, code: err.code || 'STATUT_INDISPONIBLE', error: err.message };
  }
}

/** Statut d'un remboursement (GET /refunds/{refundId}). */
async function getRefundStatus(refundId) {
  const cfg = loadConfig();
  if (cfg.mode === 'mock') {
    return { ok: false, simulated: true, code: 'MODE_MOCK', error: 'mode_mock' };
  }
  if (!refundId) return { ok: false, simulated: false, code: 'IDENTIFIANT_MANQUANT', error: 'refund_id_manquant' };
  try {
    const json = await httpJson(`/refunds/${encodeURIComponent(refundId)}`, null, { method: 'GET' });
    return { ok: true, simulated: false, data: unwrapStatusPayload(json) };
  } catch (err) {
    return { ok: false, simulated: false, code: err.code || 'STATUT_INDISPONIBLE', error: err.message };
  }
}

// ── Helpers sandbox (import paresseux) ──────────────────────────────────────
let _sandbox = null;
function getSandbox() {
  if (_sandbox === null) {
    try {
      // eslint-disable-next-line global-require
      _sandbox = require('./pawapay-sandbox.service');
    } catch {
      _sandbox = { resolvePhoneForRequest: () => null };
    }
  }
  return _sandbox;
}

function resolveSandboxPhone(sandboxContext, numeroCompte, methode) {
  const sandbox = getSandbox();
  if (typeof sandbox.resolvePhoneForRequest !== 'function') return null;
  return sandbox.resolvePhoneForRequest({
    utilisateurId: sandboxContext?.utilisateurId || null,
    commandeId: sandboxContext?.commandeId || null,
    numeroCompte,
    operateur: methode,
  });
}

function appendSandboxMetadata(metadata, sandboxResolution) {
  if (!sandboxResolution || sandboxResolution.mode !== 'sandbox') return metadata;
  return [
    ...(metadata || []),
    { fieldName: 'sandbox_scenario', fieldValue: sandboxResolution.scenario || 'NONE' },
    { fieldName: 'sandbox_operateur', fieldValue: sandboxResolution.operateur || 'NONE' },
    { fieldName: 'sandbox_statut_attendu', fieldValue: sandboxResolution.statutAttendu || 'NONE' },
    { fieldName: 'sandbox_numero_reel', fieldValue: sandboxResolution.numeroReel || 'NONE' },
  ];
}

function normalizePhone(num) {
  if (!num) return null;
  const s = String(num).replace(/[^\d+]/g, '');
  if (s.startsWith('+')) return s;
  if (s.startsWith('00')) return `+${s.slice(2)}`;
  if (s.length === 9) return `+242${s}`;
  if (s.length === 12 && s.startsWith('242')) return `+${s}`;
  return s;
}

function logConfig() {
  const summary = describeConfig();
  logInfo({ msg: 'pawapay_config', ...summary });
  if (summary.warnings && summary.warnings.length > 0) {
    logWarn({ msg: 'pawapay_config_migration', mode: summary.mode, warnings: summary.warnings });
  }
  if (!summary.valid) {
    logWarn({ msg: 'pawapay_config_invalide', mode: summary.mode, errors: summary.errors });
  }
}

module.exports = {
  getConfig,
  getMode,
  isLive,
  isSandbox,
  isMock,
  initiateDeposit,
  initiatePayout,
  initiateRefund,
  getDepositStatus,
  getPayoutStatus,
  getRefundStatus,
  normalizePhone,
  countryToCorrespondent,
  providerToType,
  logConfig,
  describeConfig,
};
