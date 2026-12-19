/**
 * Controller — Paiement client
 * Wrapper rétro-compatible. Délègue à `payments/services/payment.service`.
 */

const { getDb } = require('../config/db');
const { createHttpError, requireFields } = require('../utils/http');
const { payOrderForClient, isTestPaymentMode, PAYMENT_MODE } = require('../services/payment.service');
const paymentStatusService = require('../payments/services/payment-status.service');
const { getPricingConfig, getPublicPricingSnapshot } = require('../services/pricing.service');
const { getPublicZonesConfig } = require('../services/zones.service');
const paymentRepo = require('../payments/repositories/payment.repository');
const { paymentResponse } = require('../payments/dto/payment.dto');
const paymentStatusService = require('../payments/services/payment-status.service');

async function payOrder(req, res, next) {
  try {
    const { orderId } = req.params;
    const provider = req.body?.provider ?? req.body?.methodePaiement ?? null;
    const numeroCompte = req.body?.numero_compte || req.body?.numeroCompte || null;
    const db = getDb();

    // Anti-double transaction : si un paiement est déjà en attente, on vérifie
    // d'abord son statut réel chez PawaPay avant d'en créer un nouveau.
    const latest = await paymentRepo.findLatestForCommande(db, orderId);
    if (latest?.statut === 'valide') {
      return res.json({
        ok: true,
        deja_valide: true,
        payment_mode: PAYMENT_MODE,
        test_mode: isTestPaymentMode(),
        paiement: {
          id: latest.id,
          statut: latest.statut,
          reference: latest.reference_externe || latest.numero_transaction || latest.pawapay_deposit_id,
          methode: latest.methode,
          montant_fcfa: Number(latest.montant),
          pawapay_deposit_id: latest.pawapay_deposit_id || null,
          failure_reason: require('../payments/dto/payment.dto').publicFailureReason(latest.failure_reason),
        },
        commande_id: orderId,
      });
    }
    if (latest?.statut === 'en_attente') {
      const refreshed = await paymentStatusService.refreshPaymentStatus(db, latest);
      const current = refreshed.paiement;
      if (current.statut === 'valide') {
        return res.json({
          ok: true,
          deja_valide: true,
          payment_mode: PAYMENT_MODE,
          test_mode: isTestPaymentMode(),
          paiement: {
            id: current.id,
            statut: current.statut,
            reference: current.referenceExterne || current.numeroTransaction || current.pawapayDepositId,
            methode: current.methode,
            montant_fcfa: Number(current.montantFcfa),
            pawapay_deposit_id: current.pawapayDepositId || null,
            failure_reason: require('../payments/dto/payment.dto').publicFailureReason(current.failureReason),
          },
          commande_id: orderId,
        });
      }
      if (current.statut !== 'echoue') {
        if (refreshed.verification === 'indisponible') {
          const err = new Error("Le statut de votre paiement n'a pas pu être vérifié. Patientez quelques instants puis réessayez.");
          err.status = 503;
          err.code = 'PAIEMENT_STATUT_INCONNU';
          throw err;
        }
        // Transaction déjà en cours : aucune nouvelle transaction créée.
        return res.json({
          ok: true,
          deja_valide: false,
          deja_en_attente: true,
          payment_mode: PAYMENT_MODE,
          test_mode: isTestPaymentMode(),
          paiement: {
            id: current.id,
            statut: current.statut,
            reference: current.referenceExterne || current.numeroTransaction || current.pawapayDepositId,
            methode: current.methode,
            montant_fcfa: Number(current.montantFcfa),
            pawapay_deposit_id: current.pawapayDepositId || null,
            failure_reason: require('../payments/dto/payment.dto').publicFailureReason(current.failureReason),
          },
          commande_id: orderId,
        });
      }
    }

    const result = await payOrderForClient(db, orderId, req.auth.userId, {
      provider,
      numero_compte: numeroCompte,
    });
    // La notification « paiement confirmé » n'est envoyée que si le paiement
    // est déjà passé à « valide » dans cet appel (mode test / simulation). En
    // live, le dépôt reste « en_attente » et c'est le webhook PawaPay qui
    // confirme puis notifie — évite un message prématuré + doublon.
    if (!result.deja_valide && result.simulation) {
      const { notifyPaymentConfirmed } = require('../services/order-notify.service');
      await notifyPaymentConfirmed(db, result.commande.id, req.auth.userId);
    }
    return res.json({
      ok: true,
      deja_valide: result.deja_valide,
      payment_mode: PAYMENT_MODE,
      test_mode: isTestPaymentMode(),
      paiement: {
        id: result.paiement.id,
        statut: result.paiement.statut,
        reference:
          result.paiement.reference_externe ||
          result.paiement.numero_transaction ||
          result.paiement.pawapay_deposit_id ||
          null,
        methode: result.paiement.methode,
        montant_fcfa: Number(result.paiement.montant),
        pawapay_deposit_id: result.paiement.pawapay_deposit_id || null,
        failure_reason: require('../payments/dto/payment.dto').publicFailureReason(
          result.paiement.failure_reason,
        ),
      },
      commande_id: result.commande.id,
    });
  } catch (error) {
    return next(error);
  }
}

async function getPaymentStatus(req, res, next) {
  try {
    const { orderId } = req.params;
    const db = getDb();
    const paiement = await paymentRepo.findLatestForCommande(db, orderId);
    if (!paiement) return res.status(404).json({ code: 'PAIEMENT_INTROUVABLE' });
    // Vérifie le statut réel auprès de PawaPay sans jamais créer de nouvelle
    // transaction. En cas d'indisponibilité, `verification` = 'indisponible'.
    const refreshed = await paymentStatusService.refreshPaymentStatus(db, paiement);
    return res.json({
      ...paymentResponse(refreshed.paiement),
      verification: refreshed.verification,
    });
  } catch (error) {
    return next(error);
  }
}

async function getPaymentMode(req, res) {
  return res.json({
    mode: PAYMENT_MODE,
    test_mode: isTestPaymentMode(),
    providers: ['airtel_money', 'mtn_money', 'portefeuille_golivra'],
    pays_supportes: ['CG'],
  });
}

async function getPricingConfigHandler(req, res, next) {
  try {
    const db = getDb();
    const config = await getPricingConfig(db);
    const snapshot = getPublicPricingSnapshot(config);
    try {
      snapshot.zones = await getPublicZonesConfig(db);
    } catch {
      snapshot.zones = null;
    }
    return res.json(snapshot);
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  payOrder,
  getPaymentStatus,
  getPaymentMode,
  getPricingConfigHandler,
};
