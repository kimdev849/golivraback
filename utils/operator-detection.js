/**
 * Détection de l'opérateur Mobile Money Congo à partir du numéro.
 *
 * Règles (Congo Brazzaville, +242) :
 *   - 24206… → mtn_money   (MTN_MOMO_COG)
 *   - 24205… → airtel_money (AIRTEL_COG)
 *   - autres → null (opérateur non reconnu)
 *
 * Accepte les formats : +242 06 XXX XX XX, 24206XXXXXXX, 06XXXXXXX, 06 XX XX XX XX.
 */

function toCgDigits(phone) {
  if (phone == null) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 9) digits = `242${digits}`;
  return digits;
}

function detectOperatorFromPhone(phone) {
  const digits = toCgDigits(phone);
  if (digits.length !== 12 || !digits.startsWith('242')) return null;
  if (digits.startsWith('24206')) return 'mtn_money';
  if (digits.startsWith('24205')) return 'airtel_money';
  return null;
}

/** Vrai si le numéro est un numéro congolais exploitable (9 chiffres après +242). */
function isCgMobileNumber(phone) {
  const digits = toCgDigits(phone);
  return digits.length === 12 && digits.startsWith('242');
}

module.exports = {
  detectOperatorFromPhone,
  isCgMobileNumber,
  toCgDigits,
};
