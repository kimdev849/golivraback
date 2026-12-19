/**
 * Configuration — PawaPay
 * ───────────────────────────────────────────────────────────────────────────
 * Noms canoniques (définitifs, cf. .env.example et payments/README.md) :
 *   - PAWAPAY_MODE                  : mock | sandbox | live (défaut : mock)
 *   - PAWAPAY_API_BASE              : URL de l'environnement choisi
 *   - PAWAPAY_SANDBOX_API_KEY       : token Sandbox (mode sandbox)
 *   - PAWAPAY_LIVE_API_KEY          : token production (mode live)
 *   - PAWAPAY_CALLBACK_PUBLIC_KEY   : clé publique PEM (callbacks signés, optionnelle)
 *   - PAWAPAY_WEBHOOK_SECRET        : secret HMAC historique (optionnel)
 *
 * Trois modes stricts, sans recoupement :
 *   - mock    : aucun appel réseau vers PawaPay (simulation locale).
 *   - sandbox : https://api.sandbox.pawapay.io + PAWAPAY_SANDBOX_API_KEY.
 *   - live    : https://api.pawapay.io + PAWAPAY_LIVE_API_KEY.
 *
 * Migration douce des anciens noms (encore lus, avec avertissement) :
 *   - PAYMENT_MODE      → PAWAPAY_MODE
 *   - PAWAPAY_BASE_URL  → PAWAPAY_API_BASE
 *   - PAWAPAY_API_KEY   → PAWAPAY_SANDBOX_API_KEY ou PAWAPAY_LIVE_API_KEY
 * Les anciens noms ne doivent plus être utilisés dans .env.example, .env ni
 * Render. Une combinaison incohérente rend la configuration invalide et bloque
 * tout appel réseau. Les secrets ne sont jamais journalisés.
 */

const SANDBOX_BASE_URL = 'https://api.sandbox.pawapay.io';
const LIVE_BASE_URL = 'https://api.pawapay.io';
const MODES = ['mock', 'sandbox', 'live'];

const TOKEN_ENV_BY_MODE = {
  sandbox: 'PAWAPAY_SANDBOX_API_KEY',
  live: 'PAWAPAY_LIVE_API_KEY',
};

const URL_ENV_BY_MODE = {
  sandbox: SANDBOX_BASE_URL,
  live: LIVE_BASE_URL,
};

function trim(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function normalizeUrl(url) {
  return trim(url).replace(/\/+$/, '');
}

/** 'test' | 'mock' | 'dev' → 'mock' ; 'sandbox' → 'sandbox' ; 'live' → 'live'. */
function normalizeMode(raw) {
  const value = trim(raw).toLowerCase();
  if (!value) return null;
  if (['test', 'mock', 'dev'].includes(value)) return 'mock';
  if (value === 'sandbox' || value === 'live') return value;
  return null;
}

function isHttpUrl(value) {
  return /^https:\/\/[^\s]+$/i.test(value);
}

/**
 * Charge et valide la configuration PawaPay.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{
 *   mode: 'mock'|'sandbox'|'live',
 *   baseUrl: string|null,
 *   token: string,
 *   tokenEnvName: string|null,
 *   webhookSecret: string,
 *   callbackPublicKey: string,
 *   valid: boolean,
 *   errors: string[],
 *   warnings: string[],
 *   isMock: boolean,
 *   isSandbox: boolean,
 *   isLive: boolean
 * }}
 */
function loadConfig(env = process.env) {
  const errors = [];
  const warnings = [];

  // ── Mode ────────────────────────────────────────────────────────────────
  const rawMode = trim(env.PAWAPAY_MODE);
  const legacyMode = trim(env.PAYMENT_MODE);

  let mode = 'mock';
  if (rawMode) {
    const normalized = normalizeMode(rawMode);
    if (!normalized) {
      errors.push(`PAWAPAY_MODE invalide ("${rawMode}") : valeurs attendues mock, sandbox ou live.`);
    } else {
      mode = normalized;
    }
  }
  if (legacyMode) {
    const legacy = normalizeMode(legacyMode);
    if (!legacy) {
      errors.push(`PAYMENT_MODE (ancien nom) invalide ("${legacyMode}") : valeurs attendues mock, test, sandbox ou live.`);
    } else if (rawMode) {
      const canonical = normalizeMode(rawMode);
      if (canonical && canonical !== legacy) {
        errors.push('PAWAPAY_MODE et PAYMENT_MODE (ancien nom) se contredisent : supprimer PAYMENT_MODE.');
      } else {
        warnings.push('PAYMENT_MODE (ancien nom) détecté : migrer vers PAWAPAY_MODE puis supprimer PAYMENT_MODE.');
      }
    } else {
      mode = legacy;
      warnings.push(`PAYMENT_MODE (ancien nom) migré vers PAWAPAY_MODE=${legacy}.`);
    }
  }

  // ── URL ─────────────────────────────────────────────────────────────────
  const baseApi = trim(env.PAWAPAY_API_BASE);
  const legacyBase = trim(env.PAWAPAY_BASE_URL);
  if (legacyBase) {
    if (baseApi) {
      if (normalizeUrl(baseApi) !== normalizeUrl(legacyBase)) {
        errors.push('PAWAPAY_API_BASE et PAWAPAY_BASE_URL (ancien nom) diffèrent : garder PAWAPAY_API_BASE uniquement.');
      } else {
        warnings.push('PAWAPAY_BASE_URL (ancien nom) détecté : migrer vers PAWAPAY_API_BASE puis supprimer PAWAPAY_BASE_URL.');
      }
    } else {
      warnings.push('PAWAPAY_BASE_URL (ancien nom) migré vers PAWAPAY_API_BASE.');
    }
  }
  const configuredUrl = normalizeUrl(baseApi || legacyBase);
  if (configuredUrl && !isHttpUrl(configuredUrl)) {
    errors.push('URL PawaPay invalide : une URL https est attendue.');
  }

  // ── Tokens ──────────────────────────────────────────────────────────────
  const sandboxToken = trim(env.PAWAPAY_SANDBOX_API_KEY);
  const liveToken = trim(env.PAWAPAY_LIVE_API_KEY);
  const legacyToken = trim(env.PAWAPAY_API_KEY);

  let baseUrl = null;
  let token = '';
  let tokenEnvName = null;

  if (mode === 'mock') {
    // Aucun réseau : ni URL ni token ne sont utilisés.
    baseUrl = null;
    if (legacyToken) {
      warnings.push('PAWAPAY_API_KEY (ancien nom) ignoré en mode mock : migrer vers PAWAPAY_SANDBOX_API_KEY / PAWAPAY_LIVE_API_KEY.');
    }
  } else {
    const expectedUrl = URL_ENV_BY_MODE[mode];
    baseUrl = expectedUrl;
    tokenEnvName = TOKEN_ENV_BY_MODE[mode];

    if (configuredUrl && configuredUrl !== expectedUrl) {
      errors.push(
        `URL PawaPay incohérente avec le mode ${mode} : ${configuredUrl} reçue, ${expectedUrl} attendue.`,
      );
    }

    const specificToken = mode === 'sandbox' ? sandboxToken : liveToken;
    token = specificToken;

    if (legacyToken) {
      if (specificToken) {
        errors.push(
          `PAWAPAY_API_KEY (ancien nom) et ${tokenEnvName} sont définis ensemble : supprimer PAWAPAY_API_KEY.`,
        );
      } else {
        // Migration douce : l'ancien token unique devient le token du mode courant.
        token = legacyToken;
        warnings.push(`PAWAPAY_API_KEY (ancien nom) migré vers ${tokenEnvName}.`);
      }
    }

    if (!token) {
      const otherTokenEnv = mode === 'sandbox' ? 'PAWAPAY_LIVE_API_KEY' : 'PAWAPAY_SANDBOX_API_KEY';
      const otherToken = mode === 'sandbox' ? liveToken : sandboxToken;
      if (otherToken) {
        errors.push(
          `${otherTokenEnv} est défini mais ce n'est pas le token du mode ${mode} : renseigner ${tokenEnvName}.`,
        );
      } else {
        errors.push(`${tokenEnvName} est requis en mode ${mode}.`);
      }
    }
  }

  const config = {
    mode,
    baseUrl,
    token,
    tokenEnvName,
    webhookSecret: trim(env.PAWAPAY_WEBHOOK_SECRET),
    callbackPublicKey: trim(env.PAWAPAY_CALLBACK_PUBLIC_KEY),
    valid: errors.length === 0,
    errors,
    warnings,
  };
  config.isMock = mode === 'mock';
  config.isSandbox = mode === 'sandbox';
  config.isLive = mode === 'live';
  return config;
}

/** Résumé sûr (aucun secret) pour les logs et diagnostics. */
function describeConfig(env = process.env) {
  const cfg = loadConfig(env);
  return {
    mode: cfg.mode,
    base_url: cfg.baseUrl,
    token_env: cfg.tokenEnvName,
    token_set: Boolean(cfg.token),
    webhook_secret_set: Boolean(cfg.webhookSecret),
    callback_public_key_set: Boolean(cfg.callbackPublicKey),
    valid: cfg.valid,
    errors: cfg.errors,
    warnings: cfg.warnings,
  };
}

module.exports = {
  SANDBOX_BASE_URL,
  LIVE_BASE_URL,
  MODES,
  loadConfig,
  describeConfig,
  normalizeMode,
  normalizeUrl,
  isHttpUrl,
};
