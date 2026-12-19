/**
 * Webhook PawaPay — deposit (paiement client)
 *
 * Réception des événements de paiement Mobile Money.
 * - Le callback est un déclencheur : avant toute validation, le statut, le
 *   montant, la devise et l'identifiant sont vérifiés auprès de PawaPay
 *   (cf. pawapay-verification.service).
 * - COMPLETED (confirmé par PawaPay) → paie "valide" + escrow
 * - FAILED (confirmé par PawaPay)    → paie "echoue"
 * - En mode mock : aucun traitement (aucun appel réseau).
 * - Idempotent : journal pawapay_events (event_type, pawapay_id) + contrôles
 *   de statut.
 */

const paymentRepo = require('../repositories/payment.repository');
const escrowService = require('../services/escrow.service');
const { pickString, isSuccessStatus, isFailedStatus, extractMetadata, extractPawapayId } = require('../dto/webhook.dto');
const { info: logInfo, warn: logWarn, error: logError } = require('../../utils/logger');
const { loadConfig } = require('../config/pawapay.config');
const { verifyCallbackSignature } = require('../services/pawapay-callback-signature.service');
const { verifyDepositWithPawapay } = require('../services/pawapay-verification.service');

async function eventAlreadyLogged(db, depositId) {
  if (!depositId) return false;
  try {
    const { data, error } = await db
      .from('pawapay_events')
      .select('id')
      .eq('event_type', 'deposit')
      .eq('pawapay_id', depositId)
      .limit(1)
      .maybeSingle();
    if (error) return false;
    return Boolean(data);
  } catch {
    return false;
  }
}

async function findPaiement(db, { depositId, meta }) {
  if (depositId) {
    const p = await paymentRepo.findByDepositId(db, depositId);
    if (p) return p;
  }
  const paiementId = pickString(meta.paiementId, meta.paiement_id);
  if (paiementId) {
    const p = await paymentRepo.findById(db, paiementId);
    if (p) return p;
  }
  const commandeId = pickString(meta.commandeId, meta.commande_id);
  if (commandeId) {
    return paymentRepo.findLatestForCommande(db, commandeId);
  }
  return null;
}

async function logEvent(db, { depositId, status, paiementId, payload }) {
  if (!depositId) return { inserted: false, reason: 'pawapay_id_manquant' };
  const { data, error } = await db
    .from('pawapay_events')
    .insert({
      event_type: 'deposit',
      pawapay_id: depositId,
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

  // Mode mock : aucun appel réseau, aucun traitement de callback.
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
  const depositId = extractPawapayId('deposit', payload);
  const meta = extractMetadata(payload.metadata);

  const paiement = await findPaiement(db, { depositId, meta });

  if (paiement) {
    if (!depositId) {
      logWarn({ msg: 'pawapay_deposit_id_manquant', paiementId: paiement.id });
      return { ok: false, code: 'IDENTIFIANT_MANQUANT' };
    }

    // Idempotence : événement déjà traité → on ne refait rien.
    if (await eventAlreadyLogged(db, depositId)) {
      return { ok: true, dejaTraite: true };
    }

    // Vérification officielle auprès de PawaPay (statut + id + montant + devise).
    const verification = await verifyDepositWithPawapay({
      depositId,
      expectedAmount: paiement.montantFcfa,
      expectedCurrency: 'XAF',
    });
    if (!verification.ok) {
      logWarn({
        msg: 'pawapay_deposit_verification_refusee',
        depositId,
        paiementId: paiement.id,
        code: verification.code,
      });
      return { ok: false, code: verification.code, verifie: false };
    }

    const remoteStatus = verification.status;
    logInfo({
      msg: 'pawapay_deposit_webhook',
      depositId,
      status: remoteStatus,
      callbackStatus,
      paiementId: paiement.id,
      signatureScheme: sigCheck.scheme,
      signatureVerified: sigCheck.verified,
    });

    // Statut non terminal (ACCEPTED, SUBMITTED, PENDING, PROCESSING…) : le
    // paiement reste « en_attente ». On ne journalise PAS d'événement ici,
    // sinon le futur callback COMPLETED/FAILED serait vu comme « déjà traité ».
    if (!isSuccessStatus(remoteStatus) && !isFailedStatus(remoteStatus)) {
      return { ok: true, ignored: 'statut_non_terminal', status: remoteStatus, terminal: false };
    }

    try {
      const log = await logEvent(db, { depositId, status: remoteStatus, paiementId: paiement.id, payload });
      if (log.duplicate) return { ok: true, dejaTraite: true };
    } catch (err) {
      logError({ msg: 'pawapay_deposit_log_failed', error: err.message });
    }

    if (isSuccessStatus(remoteStatus)) {
      if (paiement.statut === 'valide') return { ok: true, dejaValide: true };
      const now = new Date().toISOString();
      const updated = await paymentRepo.update(db, paiement.id, {
        statut: 'valide',
        pawapay_deposit_id: depositId || paiement.pawapayDepositId,
        reference_externe: depositId || paiement.referenceExterne,
        numero_transaction: depositId || paiement.numeroTransaction,
        paye_at: now,
        metadata: { ...(paiement.metadata || {}), pawapay_deposit: { payload, received_at: now } },
      });

      // Déclenche l'escrow
      try {
        const { escrows, totalBloqueFcfa } = await escrowService.hold(db, updated.commandeId, updated.id);

        const { data: cmd } = await db
          .from('commandes')
          .select('statut, expiree_at')
          .eq('id', updated.commandeId)
          .maybeSingle();
        if (cmd) {
          const patch = {
            paiement_limite_at: null,
            updated_at: new Date().toISOString(),
          };
          if (
            cmd.expiree_at == null &&
            (cmd.statut === 'en_attente' || cmd.statut === 'partiellement_acceptee')
          ) {
            patch.acceptation_limite_at = new Date(Date.now() + 5 * 60 * 1000).toISOString();
          }
          await db.from('commandes').update(patch).eq('id', updated.commandeId);
        }

        if (cmd && (cmd.expiree_at != null || cmd.statut === 'remboursee' || cmd.statut === 'annulee')) {
          try {
            await escrowService.refundAllForCommande(db, updated.commandeId, {
              motif: 'Paiement reçu après expiration de la commande',
              payoutClient: false,
            });
            logWarn({ msg: 'escrow_refund_paid_after_expiry', paiementId: updated.id, commandeId: updated.commandeId });
          } catch (err) {
            logError({ msg: 'escrow_refund_paid_after_expiry', paiementId: updated.id, error: err.message });
          }
        }

        try {
          const { notifyPaymentConfirmed } = require('../../services/order-notify.service');
          await notifyPaymentConfirmed(db, updated.commandeId, updated.utilisateurId);
        } catch (err) {
          logWarn({ msg: 'pawapay_deposit_notify', paiementId: updated.id, error: err.message });
        }

        return { ok: true, paiement: updated, escrow: { escrows, totalBloqueFcfa } };
      } catch (err) {
        logError({ msg: 'escrow_hold_after_deposit', paiementId: updated.id, error: err.message });
        return { ok: true, paiement: updated, escrowError: err.message };
      }
    }

    if (isFailedStatus(remoteStatus)) {
      if (paiement.statut === 'echoue') return { ok: true, dejaEchec: true };
      const now = new Date().toISOString();
      const updated = await paymentRepo.update(db, paiement.id, {
        statut: 'echoue',
        pawapay_deposit_id: depositId || paiement.pawapayDepositId,
        failure_reason: remoteStatus,
        metadata: { ...(paiement.metadata || {}), pawapay_deposit: { payload, received_at: now } },
      });
      return { ok: true, paiement: updated, echec: true };
    }

    return { ok: true, ignored: 'statut_ignore', status: remoteStatus };
  }

  // Paiement d'une LIVRAISON externe (le commerce paie les frais de livraison).
  if (!depositId) return { ok: true, ignored: 'paiement_introuvable' };

  let livraison = null;
  try {
    const { findLivraisonByDepositId } = require('../../services/external-delivery.service');
    livraison = await findLivraisonByDepositId(db, depositId);
  } catch (err) {
    logWarn({ msg: 'pawapay_deposit_livraison_lookup', depositId, error: err.message });
  }
  if (!livraison) return { ok: true, ignored: 'paiement_introuvable' };

  if (await eventAlreadyLogged(db, depositId)) {
    return { ok: true, dejaTraite: true };
  }

  const snap =
    livraison.adresse_livraison_snapshot && typeof livraison.adresse_livraison_snapshot === 'object'
      ? livraison.adresse_livraison_snapshot
      : {};

  const verification = await verifyDepositWithPawapay({
    depositId,
    expectedAmount: snap.montant_livraison ?? livraison.montant_total,
    expectedCurrency: 'XAF',
  });
  if (!verification.ok) {
    logWarn({
      msg: 'pawapay_deposit_livraison_verification_refusee',
      depositId,
      livraisonId: livraison.id,
      code: verification.code,
    });
    return { ok: false, code: verification.code, verifie: false };
  }

  const remoteStatus = verification.status;
  if (!isSuccessStatus(remoteStatus) && !isFailedStatus(remoteStatus)) {
    return {
      ok: true,
      ignored: 'statut_non_terminal',
      status: remoteStatus,
      terminal: false,
      livraison_id: livraison.id,
    };
  }

  try {
    const log = await logEvent(db, { depositId, status: remoteStatus, paiementId: null, payload });
    if (log.duplicate) return { ok: true, dejaTraite: true };
  } catch (err) {
    logError({ msg: 'pawapay_deposit_log_failed', error: err.message });
  }

  if (isSuccessStatus(remoteStatus)) {
    if (snap.paiement_statut === 'valide') {
      return { ok: true, dejaValide: true, livraison_id: livraison.id };
    }
    try {
      const { confirmExternalDeliveryPayment } = require('../../services/external-delivery.service');
      await confirmExternalDeliveryPayment(db, livraison.id, { depositId });
      return { ok: true, livraison_id: livraison.id, paiement_confirme: true };
    } catch (err) {
      logWarn({ msg: 'pawapay_deposit_livraison_fallback', depositId, error: err.message });
      return { ok: false, code: 'TRAITEMENT_ECHOUE' };
    }
  }
  if (isFailedStatus(remoteStatus)) {
    try {
      const { markExternalDeliveryPaymentFailed } = require('../../services/external-delivery.service');
      await markExternalDeliveryPaymentFailed(db, livraison.id, remoteStatus);
      return { ok: true, livraison_id: livraison.id, paiement_echec: true };
    } catch (err) {
      logWarn({ msg: 'pawapay_deposit_livraison_fallback', depositId, error: err.message });
      return { ok: false, code: 'TRAITEMENT_ECHOUE' };
    }
  }
  return { ok: true, ignored: 'statut_ignore', status: remoteStatus, livraison_id: livraison.id };
}

module.exports = { handle };
