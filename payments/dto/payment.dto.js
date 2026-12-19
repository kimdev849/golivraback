/**
 * DTOs — Paiements (entrée / sortie HTTP)
 */

const { detectOperatorFromPhone } = require('../../utils/operator-detection');

/**
 * Normalise un payload de demande de paiement client.
 *
 * L'opérateur est déduit du numéro Mobile Money quand il est fourni
 * (24206… → mtn_money, 24205… → airtel_money). Sans numéro exploitable, on
 * garde l'opérateur explicitement demandé. Aucun repli silencieux sur Airtel.
 *
 * @param {object} body
 * @returns {{methode: string|null, providerCountry: string, providerCorrespondent: string|null, numeroCompte: string|null}}
 */
function normalizePaymentRequest(body = {}) {
  const methodeRaw = String(body.provider || body.methodePaiement || body.methode || '').trim().toLowerCase();
  const PROVIDERS = {
    airtel: 'airtel_money',
    airtel_money: 'airtel_money',
    mtn: 'mtn_money',
    mtn_money: 'mtn_money',
    portefeuille: 'portefeuille_golivra',
    portefeuille_golivra: 'portefeuille_golivra',
  };
  const numeroCompte = body.numero_compte || body.numeroCompte || null;
  const detected = numeroCompte ? detectOperatorFromPhone(numeroCompte) : null;
  const requested = PROVIDERS[methodeRaw] || null;
  const methode = detected || requested;
  return {
    methode,
    providerCountry: body.providerCountry || body.pays || 'CG',
    providerCorrespondent: body.providerCorrespondent || body.correspondant || null,
    numeroCompte,
  };
}

function paymentResponse(p) {
  if (!p) return null;
  return {
    id: p.id,
    statut: p.statut,
    methode: p.methode,
    montant_fcfa: p.montantFcfa,
    reference: p.referenceExterne || p.numeroTransaction || p.pawapayDepositId,
    pawapay_deposit_id: p.pawapayDepositId,
    paye_at: p.payeAt,
    cree_le: p.creeLe,
  };
}

module.exports = { normalizePaymentRequest, paymentResponse };
