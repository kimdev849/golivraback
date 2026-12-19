/**
 * Service — Vérification des callbacks PawaPay auprès de l'API
 *
 * Un callback reçu n'est JAMAIS une preuve suffisante : il est seulement un
 * déclencheur. Avant de valider (ou d'échouer) une opération, le backend
 * demande le statut officiel à PawaPay et contrôle :
 *   - l'identifiant (depositId / payoutId / refundId),
 *   - le statut,
 *   - le montant,
 *   - la devise.
 *
 * En mode mock : aucun appel réseau → vérification impossible (refus).
 */

const pawapay = require('./pawapay.service');
const { pickString, isSuccessStatus } = require('../dto/webhook.dto');

function normalizeAmount(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function normalizeCurrency(value) {
  return pickString(value) ? String(value).trim().toUpperCase() : null;
}

function sameId(a, b) {
  if (!a || !b) return false;
  return String(a).trim() === String(b).trim();
}

/**
 * Vérifie un dépôt auprès de PawaPay.
 * @returns {Promise<{ok: boolean, verified?: boolean, code?: string, status?: string, amount?: number, currency?: string}>}
 */
async function verifyDepositWithPawapay({ depositId, expectedAmount, expectedCurrency = 'XAF' }) {
  const cfg = pawapay.getConfig();
  if (cfg.mode === 'mock') {
    return { ok: false, code: 'MODE_MOCK', verified: false };
  }
  if (!depositId) return { ok: false, code: 'IDENTIFIANT_MANQUANT', verified: false };

  const res = await pawapay.getDepositStatus(depositId);
  if (!res.ok) {
    return { ok: false, code: res.code || 'STATUT_INDISPONIBLE', verified: false };
  }
  return checkRemoteDocument({
    doc: res.data,
    idFields: ['depositId', 'id'],
    expectedId: depositId,
    expectedAmount,
    expectedCurrency,
  });
}

/** Vérifie un payout (retrait) auprès de PawaPay. */
async function verifyPayoutWithPawapay({ payoutId, expectedAmount, expectedCurrency = 'XAF' }) {
  const cfg = pawapay.getConfig();
  if (cfg.mode === 'mock') {
    return { ok: false, code: 'MODE_MOCK', verified: false };
  }
  if (!payoutId) return { ok: false, code: 'IDENTIFIANT_MANQUANT', verified: false };

  const res = await pawapay.getPayoutStatus(payoutId);
  if (!res.ok) {
    return { ok: false, code: res.code || 'STATUT_INDISPONIBLE', verified: false };
  }
  return checkRemoteDocument({
    doc: res.data,
    idFields: ['payoutId', 'id'],
    expectedId: payoutId,
    expectedAmount,
    expectedCurrency,
  });
}

/** Vérifie un remboursement auprès de PawaPay. */
async function verifyRefundWithPawapay({ refundId, expectedAmount, expectedCurrency = 'XAF' }) {
  const cfg = pawapay.getConfig();
  if (cfg.mode === 'mock') {
    return { ok: false, code: 'MODE_MOCK', verified: false };
  }
  if (!refundId) return { ok: false, code: 'IDENTIFIANT_MANQUANT', verified: false };

  const res = await pawapay.getRefundStatus(refundId);
  if (!res.ok) {
    return { ok: false, code: res.code || 'STATUT_INDISPONIBLE', verified: false };
  }
  return checkRemoteDocument({
    doc: res.data,
    idFields: ['refundId', 'id'],
    expectedId: refundId,
    expectedAmount,
    expectedCurrency,
  });
}

/**
 * Contrôle le document officiel renvoyé par PawaPay.
 * Distingue deux familles de résultats :
 *   - `ok: true`      : statut terminal confirmé par PawaPay + id/montant/devise conformes ;
 *   - `ok: false`     : refus (statut non terminal, échec, ou donnée non conforme).
 */
function checkRemoteDocument({ doc, idFields, expectedId, expectedAmount, expectedCurrency }) {
  if (!doc || typeof doc !== 'object') {
    return { ok: false, code: 'REPONSE_INVALIDE', verified: false };
  }

  let remoteStatus = pickString(doc.status, doc.transactionStatus, doc.State);
  remoteStatus = remoteStatus ? remoteStatus.toUpperCase() : null;
  if (!remoteStatus) return { ok: false, code: 'STATUT_ABSENT', verified: false };

  const success = isSuccessStatus(remoteStatus);
  const failed = ['FAILED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'ERROR'].includes(remoteStatus);
  // Motif d'échec précis renvoyé par PawaPay (ex. INSUFFICIENT_BALANCE), jamais
  // affiché brut au client : le DTO le normalise en code public.
  const failureReason = pickString(doc.failureReason, doc.failureCode, doc.reason);
  // Statut non terminal (PENDING, PROCESSING…) : rien à valider.
  if (!success && !failed) {
    return { ok: true, verified: true, status: remoteStatus, terminal: false, failureReason };
  }

  // Pour tout statut terminal (succès comme échec), l'identifiant, le montant
  // et la devise doivent correspondre à l'opération locale.
  const remoteId = idFields.map((f) => doc[f]).find((v) => v !== undefined && v !== null && String(v).trim());
  if (!sameId(remoteId, expectedId)) {
    return { ok: false, code: 'IDENTIFIANT_INVALIDE', verified: false, status: remoteStatus, failureReason };
  }

  const expected = normalizeAmount(expectedAmount);
  const remote = normalizeAmount(doc.amount);
  if (expected === null || remote === null || expected !== remote) {
    return {
      ok: false,
      code: 'MONTANT_INVALIDE',
      verified: false,
      status: remoteStatus,
      amount: remote,
      expected_amount: expected,
      failureReason,
    };
  }

  const expectedCur = normalizeCurrency(expectedCurrency || 'XAF');
  const remoteCur = normalizeCurrency(doc.currency);
  if (!remoteCur || remoteCur !== expectedCur) {
    return {
      ok: false,
      code: 'DEVISE_INVALIDE',
      verified: false,
      status: remoteStatus,
      currency: remoteCur,
      expected_currency: expectedCur,
      failureReason,
    };
  }

  return {
    ok: true,
    verified: true,
    status: remoteStatus,
    success,
    terminal: true,
    amount: remote,
    currency: remoteCur,
    failureReason,
  };
}

module.exports = {
  verifyDepositWithPawapay,
  verifyPayoutWithPawapay,
  verifyRefundWithPawapay,
  checkRemoteDocument,
  normalizeAmount,
  normalizeCurrency,
};
