/**
 * Webhook PawaPay — payout (retrait)
 *
 * Le callback est un déclencheur : le statut officiel, le montant, la devise
 * et l'identifiant du payout sont vérifiés auprès de PawaPay avant de
 * confirmer ou d'échouer un retrait.
 */

const withdrawalRepo = require('../repositories/withdrawal.repository');
const withdrawalService = require('../services/withdrawal.service');
const { pickString, isSuccessStatus, isFailedStatus, isProcessingStatus, extractPawapayId, extractMetadata } = require('../dto/webhook.dto');
const { info: logInfo, warn: logWarn, error: logError } = require('../../utils/logger');
const { loadConfig } = require('../config/pawapay.config');
const { verifyCallbackSignature } = require('../services/pawapay-callback-signature.service');
const { verifyPayoutWithPawapay } = require('../services/pawapay-verification.service');

async function eventAlreadyLogged(db, payoutId) {
  if (!payoutId) return false;
  try {
    const { data, error } = await db
      .from('pawapay_events')
      .select('id')
      .eq('event_type', 'payout')
      .eq('pawapay_id', payoutId)
      .limit(1)
      .maybeSingle();
    if (error) return false;
    return Boolean(data);
  } catch {
    return false;
  }
}

async function findPayout(db, { payoutId, meta }) {
  if (payoutId) {
    const p = await withdrawalRepo.findPayoutByPayoutId(db, payoutId);
    if (p) return p;
  }
  const withdrawalId = pickString(meta.withdrawalId, meta.withdrawal_id);
  if (withdrawalId) {
    return withdrawalRepo.findPayoutByWithdrawalId(db, withdrawalId);
  }
  return null;
}

async function logEvent(db, { payoutId, status, payload }) {
  if (!payoutId) return { inserted: false, reason: 'pawapay_id_manquant' };
  const { data, error } = await db
    .from('pawapay_events')
    .insert({
      event_type: 'payout',
      pawapay_id: payoutId,
      status: status || null,
      payload: payload || {},
    })
    .select('id')
    .maybeSingle();
  if (error) {
    if (/unique|duplicate/i.test(error.message || '')) {
      return { inserted: false, duplicate: true };
    }
    throw error;
  }
  return { inserted: true, id: data?.id };
}

async function handle(db, payload, options = {}) {
  const { rawBody, signature, headers, method, path } = options;

  if (loadConfig().mode === 'mock') {
    return { ok: true, ignored: 'mode_mock' };
  }

  const sigCheck = verifyCallbackSignature({
    rawBody: rawBody !== undefined ? rawBody : JSON.stringify(payload || {}),
    headers,
    method,
    path,
    legacySignature: signature,
  });
  if (!sigCheck.ok) {
    return { ok: false, code: 'SIGNATURE_INVALIDE', scheme: sigCheck.scheme, reason: sigCheck.reason };
  }

  const callbackStatus = pickString(payload.status, payload.transactionStatus, payload.State);
  const payoutId = extractPawapayId('payout', payload);
  const meta = extractMetadata(payload.metadata);

  const payoutRow = await findPayout(db, { payoutId, meta });
  if (!payoutRow) return { ok: true, ignored: 'payout_introuvable' };

  if (!payoutId) return { ok: false, code: 'IDENTIFIANT_MANQUANT' };
  if (await eventAlreadyLogged(db, payoutId)) return { ok: true, dejaTraite: true };

  const verification = await verifyPayoutWithPawapay({
    payoutId,
    expectedAmount: payoutRow.montantFcfa,
    expectedCurrency: payoutRow.devise || 'XAF',
  });
  if (!verification.ok) {
    logWarn({
      msg: 'pawapay_payout_verification_refusee',
      payoutId,
      code: verification.code,
    });
    return { ok: false, code: verification.code, verifie: false };
  }

  const remoteStatus = verification.status;
  logInfo({
    msg: 'pawapay_payout_webhook',
    payoutId,
    status: remoteStatus,
    callbackStatus,
    signatureScheme: sigCheck.scheme,
    signatureVerified: sigCheck.verified,
  });

  const now = new Date().toISOString();

  // Statut non terminal (ACCEPTED, SUBMITTED, PENDING, PROCESSING…) : le
  // payout reste en traitement. Aucun événement journalisé → le futur
  // callback COMPLETED/FAILED sera bien traité.
  if (isProcessingStatus(remoteStatus)) {
    await withdrawalRepo.updatePayout(db, payoutRow.id, {
      statut: 'en_traitement',
      response_payload: { ...(payoutRow.responsePayload || {}), webhook: payload },
    });
    return { ok: true, payoutRow, processing: true };
  }

  if (!isSuccessStatus(remoteStatus) && !isFailedStatus(remoteStatus)) {
    return { ok: true, ignored: 'statut_non_terminal', status: remoteStatus, terminal: false };
  }

  try {
    const log = await logEvent(db, { payoutId, status: remoteStatus, payload });
    if (log.duplicate) return { ok: true, dejaTraite: true };
  } catch (err) {
    logError({ msg: 'pawapay_payout_log_failed', error: err.message });
  }

  if (isSuccessStatus(remoteStatus)) {
    await withdrawalRepo.updatePayout(db, payoutRow.id, {
      statut: 'reussi',
      termine_at: now,
      response_payload: { ...(payoutRow.responsePayload || {}), webhook: payload },
    });
    const completed = await withdrawalService.completeWithdrawal(db, null, { payoutId });
    return { ok: true, ...completed };
  }

  if (isFailedStatus(remoteStatus)) {
    await withdrawalRepo.updatePayout(db, payoutRow.id, {
      statut: 'echoue',
      termine_at: now,
      erreur: remoteStatus,
      response_payload: { ...(payoutRow.responsePayload || {}), webhook: payload },
    });
    const failed = await withdrawalService.failWithdrawal(db, payoutRow.withdrawalId || null, `PawaPay ${remoteStatus}`);
    return { ok: true, ...failed };
  }

  return { ok: true, ignored: 'statut_ignore', status: remoteStatus };
}

module.exports = { handle };
