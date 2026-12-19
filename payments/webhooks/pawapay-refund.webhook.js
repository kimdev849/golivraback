/**
 * Webhook PawaPay — refund (remboursement)
 *
 * Le callback est un déclencheur : le statut, le montant, la devise et
 * l'identifiant du remboursement sont vérifiés auprès de PawaPay avant de
 * marquer le paiement "rembourse" et de débloquer l'escrow.
 */

const paymentRepo = require('../repositories/payment.repository');
const escrowService = require('../services/escrow.service');
const { pickString, isSuccessStatus, isFailedStatus, extractPawapayId, extractMetadata } = require('../dto/webhook.dto');
const { info: logInfo, warn: logWarn, error: logError } = require('../../utils/logger');
const { loadConfig } = require('../config/pawapay.config');
const { verifyCallbackSignature } = require('../services/pawapay-callback-signature.service');
const { verifyRefundWithPawapay } = require('../services/pawapay-verification.service');

async function eventAlreadyLogged(db, refundId) {
  if (!refundId) return false;
  try {
    const { data, error } = await db
      .from('pawapay_events')
      .select('id')
      .eq('event_type', 'refund')
      .eq('pawapay_id', refundId)
      .limit(1)
      .maybeSingle();
    if (error) return false;
    return Boolean(data);
  } catch {
    return false;
  }
}

async function findPaiement(db, { meta }) {
  const paiementId = pickString(meta.paiementId, meta.paiement_id);
  if (paiementId) return paymentRepo.findById(db, paiementId);
  const commandeId = pickString(meta.commandeId, meta.commande_id);
  if (commandeId) return paymentRepo.findLatestForCommande(db, commandeId);
  return null;
}

async function logEvent(db, { refundId, status, paiementId, payload }) {
  if (!refundId) return { inserted: false, reason: 'pawapay_id_manquant' };
  const { data, error } = await db
    .from('pawapay_events')
    .insert({
      event_type: 'refund',
      pawapay_id: refundId,
      status: status || null,
      paiement_id: paiementId || null,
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
  const refundId = extractPawapayId('refund', payload);
  const meta = extractMetadata(payload.metadata);

  const paiement = await findPaiement(db, { meta });
  if (!paiement) return { ok: true, ignored: 'paiement_introuvable' };
  if (!refundId) return { ok: false, code: 'IDENTIFIANT_MANQUANT' };

  if (await eventAlreadyLogged(db, refundId)) return { ok: true, dejaTraite: true };
  if (paiement.statut === 'rembourse') return { ok: true, dejaRembourse: true };

  const verification = await verifyRefundWithPawapay({
    refundId,
    expectedAmount: paiement.montantFcfa,
    expectedCurrency: 'XAF',
  });
  if (!verification.ok) {
    logWarn({
      msg: 'pawapay_refund_verification_refusee',
      refundId,
      paiementId: paiement.id,
      code: verification.code,
    });
    return { ok: false, code: verification.code, verifie: false };
  }

  const remoteStatus = verification.status;
  logInfo({
    msg: 'pawapay_refund_webhook',
    refundId,
    status: remoteStatus,
    callbackStatus,
    signatureScheme: sigCheck.scheme,
    signatureVerified: sigCheck.verified,
  });

  // Statut non terminal : rien n'est validé et aucun événement n'est journalisé
  // (sinon le futur callback terminal serait pris pour un doublon).
  if (!isSuccessStatus(remoteStatus) && !isFailedStatus(remoteStatus)) {
    return { ok: true, ignored: 'statut_non_terminal', status: remoteStatus, terminal: false };
  }

  try {
    const log = await logEvent(db, { refundId, status: remoteStatus, paiementId: paiement.id, payload });
    if (log.duplicate) return { ok: true, dejaTraite: true };
  } catch (err) {
    logError({ msg: 'pawapay_refund_log_failed', error: err.message });
  }

  if (isSuccessStatus(remoteStatus)) {
    const now = new Date().toISOString();
    const updated = await paymentRepo.update(db, paiement.id, {
      statut: 'rembourse',
      pawapay_payout_id: refundId,
      reference_externe: refundId,
      numero_transaction: refundId,
      refunded_at: now,
      metadata: { ...(paiement.metadata || {}), pawapay_refund: { payload, received_at: now } },
    });

    let refunds = [];
    try {
      refunds = await escrowService.refundAllForCommande(db, paiement.commandeId, {
        motif: 'Remboursement PawaPay',
        payoutClient: true,
      });
    } catch (err) {
      logError({ msg: 'escrow_refund_after_webhook', error: err.message });
    }

    return { ok: true, paiement: updated, refunds };
  }

  if (isFailedStatus(remoteStatus)) {
    logWarn({ msg: 'pawapay_refund_failed', refundId, status: remoteStatus });
    return { ok: true, refundEchoue: true };
  }

  return { ok: true, ignored: 'statut_ignore', status: remoteStatus };
}

module.exports = { handle };
