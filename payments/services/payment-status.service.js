/**
 * Service — Statut d'un paiement client
 *
 * Rafraîchit le statut d'un paiement en attente auprès de PawaPay (statut
 * officiel vérifié : identifiant, montant, devise) puis applique le résultat
 * terminal via deposit-settlement.service (même chemin que le webhook).
 *
 * Retourne toujours un champ `verification` :
 *   - 'confirme'     : statut local terminal (valide / echoue) ou vérifié
 *   - 'en_attente'   : PawaPay confirme ACCEPTED / SUBMITTED / PENDING / PROCESSING
 *   - 'indisponible' : impossible de vérifier (réseau, config, erreur) →
 *                      le client doit voir une erreur technique, pas un échec.
 */

const pawapay = require('./pawapay.service');
const { verifyDepositWithPawapay } = require('./pawapay-verification.service');
const { isSuccessStatus, isFailedStatus } = require('../dto/webhook.dto');
const { logDepositEvent, settleSuccess, settleFailure } = require('./deposit-settlement.service');
const { info: logInfo, warn: logWarn, error: logError } = require('../../utils/logger');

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

async function refreshPaymentStatus(db, paiement) {
  if (!paiement) return { paiement: null, verification: 'introuvable' };

  // Statut local déjà terminal : confirmé par le backend (webhook vérifié).
  if (paiement.statut === 'valide' || paiement.statut === 'echoue') {
    return { paiement, verification: 'confirme' };
  }
  if (paiement.statut !== 'en_attente') {
    return { paiement, verification: 'confirme' };
  }
  if (!paiement.pawapayDepositId) {
    // Transaction jamais transmise à PawaPay (ou initiation incertaine).
    const incertaine = Boolean(paiement.metadata?.initiation_incertaine);
    return { paiement, verification: incertaine ? 'indisponible' : 'en_attente' };
  }

  const cfg = pawapay.getConfig();
  if (cfg.mode === 'mock') {
    return { paiement, verification: 'en_attente' };
  }

  const verification = await verifyDepositWithPawapay({
    depositId: paiement.pawapayDepositId,
    expectedAmount: paiement.montantFcfa,
    expectedCurrency: 'XAF',
  });
  if (!verification.ok) {
    logWarn({
      msg: 'paiement_statut_verification_indisponible',
      paiementId: paiement.id,
      code: verification.code,
    });
    return { paiement, verification: 'indisponible' };
  }

  const remoteStatus = verification.status;
  if (!isSuccessStatus(remoteStatus) && !isFailedStatus(remoteStatus)) {
    return { paiement, verification: 'en_attente', remoteStatus };
  }

  // Déjà traité par le webhook entre-temps ? On relit l'état local.
  if (await eventAlreadyLogged(db, paiement.pawapayDepositId)) {
    const repo = require('../repositories/payment.repository');
    const fresh = await repo.findById(db, paiement.id);
    return { paiement: fresh || paiement, verification: 'confirme' };
  }

  const payload = {
    depositId: paiement.pawapayDepositId,
    status: remoteStatus,
    source: 'status_check',
  };
  try {
    const log = await logDepositEvent(db, {
      depositId: paiement.pawapayDepositId,
      status: remoteStatus,
      paiementId: paiement.id,
      payload,
    });
    if (log.duplicate) {
      const repo = require('../repositories/payment.repository');
      const fresh = await repo.findById(db, paiement.id);
      return { paiement: fresh || paiement, verification: 'confirme' };
    }
  } catch (err) {
    logError({ msg: 'paiement_statut_log_failed', error: err.message });
  }

  logInfo({
    msg: 'paiement_statut_verifie',
    paiementId: paiement.id,
    status: remoteStatus,
  });

  if (isSuccessStatus(remoteStatus)) {
    const settled = await settleSuccess(db, {
      paiement,
      depositId: paiement.pawapayDepositId,
      payload,
    });
    return { paiement: settled.paiement, verification: 'confirme' };
  }

  const settled = await settleFailure(db, {
    paiement,
    depositId: paiement.pawapayDepositId,
    remoteStatus,
    failureReason: verification.failureReason || remoteStatus,
    payload,
  });
  return { paiement: settled.paiement, verification: 'confirme' };
}

module.exports = { refreshPaymentStatus };
