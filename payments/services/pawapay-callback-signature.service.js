/**
 * Service — Vérification de signature des callbacks PawaPay
 *
 * Protocole officiel PawaPay (callbacks signés, docs v2 « Signatures in
 * callbacks ») : signature HTTP RFC 9421 (ECDSA P-256) avec les en-têtes :
 *   Signature, Signature-Input, Content-Digest.
 *
 * L'ancien contrôle HMAC-SHA256 (X-PawaPay-Signature) n'est PAS le protocole
 * officiel documenté. Il est conservé uniquement comme contrôle optionnel
 * rétro-compatible si PAWAPAY_WEBHOOK_SECRET est configuré.
 *
 * Règle : un échec de signature configurée refuse le callback. L'absence de
 * signature vérifiable ne bloque pas à elle seule, mais le handler DOIT alors
 * vérifier le statut auprès de l'API PawaPay (cf. pawapay-verification.service).
 */

const crypto = require('crypto');
const { loadConfig } = require('../config/pawapay.config');
const { warn: logWarn } = require('../../utils/logger');

function lowerHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) out[String(k).toLowerCase()] = v;
  return out;
}

function parseSignatureInput(raw) {
  // ex. sig1=("@method" "@authority" "@path" "content-digest");created=...;keyid="..."
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^,?\s*/, '');
  const m = /^([A-Za-z0-9_-]+)=\(([^)]*)\)(.*)$/.exec(trimmed);
  if (!m) return null;
  const label = m[1];
  const components = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  const params = m[3] || '';
  return { label, components, params, rawParams: `(${m[2]})${params}` };
}

function extractSignatureValue(header, label) {
  if (!header || typeof header !== 'string') return null;
  const re = new RegExp(`(?:^|,)\\s*${label}=:([^:]+):`);
  const m = re.exec(header);
  return m ? m[1] : null;
}

function checkContentDigest(rawBody, contentDigestHeader) {
  if (!contentDigestHeader) return { ok: false, reason: 'content_digest_manquant' };
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const sha256 = crypto.createHash('sha256').update(body).digest('base64');
  const match = /(?:^|,)\s*sha-?256=:([^:]+):/i.exec(String(contentDigestHeader));
  if (!match) return { ok: false, reason: 'content_digest_sha256_absent' };
  try {
    const a = Buffer.from(sha256);
    const b = Buffer.from(match[1].trim());
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, reason: 'content_digest_invalide' };
    }
  } catch {
    return { ok: false, reason: 'content_digest_invalide' };
  }
  return { ok: true };
}

function buildSignatureBase({ components, rawParams, method, path, headers }) {
  const lines = [];
  for (const component of components) {
    const name = String(component).toLowerCase();
    let value;
    if (name === '@method') value = String(method || 'POST').toUpperCase();
    else if (name === '@authority') value = headers.host || headers[':authority'];
    else if (name === '@path') value = path || headers[':path'] || '/';
    else if (name === '@signature-params') value = rawParams;
    else value = headers[name];
    if (value === undefined || value === null) return null;
    if (name === '@signature-params') continue;
    lines.push(`"${component}": ${String(value).trim()}`);
  }
  // RFC 9421 : la ligne "@signature-params" est toujours ajoutée en dernier.
  lines.push(`"@signature-params": ${rawParams}`);
  return lines.join('\n');
}

/**
 * Vérifie une signature officielle RFC 9421 (ECDSA P-256) avec la clé publique
 * PawaPay (PEM). Retourne un résultat explicite.
 */
function verifyOfficialSignature({ rawBody, headers, method, path, publicKey }) {
  const sigHeader = headers.signature;
  const inputHeader = headers['signature-input'];
  const parsed = parseSignatureInput(inputHeader);
  if (!parsed) return { ok: false, reason: 'signature_input_invalide' };

  const sigB64 = extractSignatureValue(sigHeader, parsed.label);
  if (!sigB64) return { ok: false, reason: 'signature_absente' };

  const digestCheck = checkContentDigest(rawBody, headers['content-digest']);
  if (!digestCheck.ok) return digestCheck;

  const base = buildSignatureBase({
    components: parsed.components,
    rawParams: parsed.rawParams,
    method,
    path,
    headers,
  });
  if (!base) return { ok: false, reason: 'composantes_signature_absentes' };

  let sig;
  try {
    sig = Buffer.from(sigB64, 'base64');
  } catch {
    return { ok: false, reason: 'signature_encodage_invalide' };
  }

  // RFC 9421 : ECDSA P-256. On accepte l'encodage brut (ieee-p1363) et DER.
  for (const dsaEncoding of ['ieee-p1363', 'der']) {
    try {
      if (crypto.verify('sha256', Buffer.from(base, 'utf8'), { key: publicKey, dsaEncoding }, sig)) {
        return { ok: true };
      }
    } catch {
      /* essai de l'autre encodage */
    }
  }
  return { ok: false, reason: 'signature_non_verifiee' };
}

function verifyLegacyHmac(rawBody, signatureHeader, secret) {
  if (!signatureHeader) return { ok: false, reason: 'header_manquant' };
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const provided = String(signatureHeader).replace(/^sha256=/, '').trim();
  try {
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(provided, 'hex');
    if (a.length !== b.length) return { ok: false, reason: 'longueur_invalide' };
    const ok = crypto.timingSafeEqual(a, b);
    return ok ? { ok: true } : { ok: false, reason: 'signature_invalide' };
  } catch {
    return { ok: false, reason: 'signature_invalide' };
  }
}

/**
 * Contrôle la signature d'un callback PawaPay.
 *
 * @returns {{ok: boolean, verified: boolean, scheme: string, reason?: string, code?: string}}
 */
function verifyCallbackSignature({ rawBody, headers, legacySignature, method, path } = {}) {
  const cfg = loadConfig();
  const h = lowerHeaders(headers);
  const body = rawBody !== undefined && rawBody !== null ? rawBody : '';

  // 1. Callback signé officiel PawaPay (RFC 9421).
  if (h.signature && h['signature-input']) {
    if (!cfg.callbackPublicKey) {
      // Clé publique non configurée : signature non vérifiable. La validation
      // du paiement reposera obligatoirement sur l'API de statut.
      return { ok: true, verified: false, scheme: 'pawapay-rfc9421', reason: 'cle_publique_absente' };
    }
    let pem = cfg.callbackPublicKey.replace(/\\n/g, '\n');
    const res = verifyOfficialSignature({
      rawBody: body,
      headers: h,
      method: method || h[':method'],
      path: path || h[':path'] || h['x-original-path'],
      publicKey: pem,
    });
    if (!res.ok) {
      logWarn({ msg: 'pawapay_callback_signature_invalide', scheme: 'pawapay-rfc9421', reason: res.reason });
      return { ok: false, verified: false, scheme: 'pawapay-rfc9421', code: 'SIGNATURE_INVALIDE', reason: res.reason };
    }
    return { ok: true, verified: true, scheme: 'pawapay-rfc9421' };
  }

  // 2. Contrôle HMAC legacy (optionnel, non officiel).
  const legacy = legacySignature || h['x-pawapay-signature'] || h['x-signature'];
  if (legacy && cfg.webhookSecret) {
    const res = verifyLegacyHmac(body, legacy, cfg.webhookSecret);
    if (!res.ok) {
      logWarn({ msg: 'pawapay_callback_signature_invalide', scheme: 'hmac-legacy', reason: res.reason });
      return { ok: false, verified: false, scheme: 'hmac-legacy', code: 'SIGNATURE_INVALIDE', reason: res.reason };
    }
    return { ok: true, verified: true, scheme: 'hmac-legacy' };
  }

  // 3. Aucune signature exploitable : accepté seulement comme déclencheur ; le
  // handler doit confirmer via l'API de statut PawaPay.
  return { ok: true, verified: false, scheme: 'aucune', reason: 'signature_absente' };
}

module.exports = {
  verifyCallbackSignature,
  verifyOfficialSignature,
  verifyLegacyHmac,
  parseSignatureInput,
  checkContentDigest,
};
