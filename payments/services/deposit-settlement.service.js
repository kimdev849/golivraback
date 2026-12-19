/**
 * Service — Règlement d'un dépôt PawaPay vérifié (succès / échec)
 *
 * Utilisé par le webhook deposit ET par le rafraîchissement de statut
 * (GET /api/orders/:orderId/payment-status) afin qu'un seul chemin applique
 * les règles : paiement valide/échoué, escrow, idempotence via pawapay_events.
 *
 * Aucune règle métier n'est modifiée : l'escrow et la notification sont
 * déclenchés exactement comme avant, uniquement sur un statut terminal
 * confirmé par PawaPay.
 */

const paymentRepo = require('../repositories/payment.repository');
const escrowService = require('../services/escrow.service');
const { warn: logWarn, error: logError } = require('../../utils/logger');

async function logDepositEvent(db, { depositId, status, paiementId, payload }) {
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

async function settleSuccess(db, { paiement, depositId, payload }) {
  if (paiement.statut === 'valide') return { paiement, dejaValide: true };
  const now = new Date().toISOString();
  const updated = await paymentRepo.update(db, paiement.id, {
    statut: 'valide',
    failure_reason: null,
    pawapay_deposit_id: depositId || paiement.pawapayDepositId,
    reference_externe: depositId || paiement.referenceExterne,
    numero_transaction: depositId || paiement.numeroTransaction,
    paye_at: now,
    metadata: { ...(paiement.metadata || {}), pawapay_deposit: { payload, received_at: now } },
  });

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

    return { paiement: updated, escrow: { escrows, totalBloqueFcfa } };
  } catch (err) {
    logError({ msg: 'escrow_hold_after_deposit', paiementId: updated.id, error: err.message });
    return { paiement: updated, escrowError: err.message };
  }
}

async function settleFailure(db, { paiement, depositId, remoteStatus, failureReason, payload }) {
  if (paiement.statut === 'echoue') return { paiement, dejaEchec: true };
  const now = new Date().toISOString();
  const updated = await paymentRepo.update(db, paiement.id, {
    statut: 'echoue',
    pawapay_deposit_id: depositId || paiement.pawapayDepositId,
    failure_reason: failureReason || remoteStatus,
    metadata: { ...(paiement.metadata || {}), pawapay_deposit: { payload, received_at: now } },
  });
  return { paiement: updated, dejaEchec: false };
}

module.exports = {
  logDepositEvent,
  settleSuccess,
  settleFailure,
};
