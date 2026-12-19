# Module Paiements — GoLivra

Architecture refactorisée du système de paiement, escrow, commissions et retraits GoLivra, intégrée à **PawaPay**.

## Structure

```
payments/
├── entities/         # Mappers DB → objets JS
├── repositories/     # Accès SQL Supabase (lecture/écriture brute)
├── services/         # Logique métier
│   ├── commission.service.js    # Moteur de commission (ventes + livraison)
│   ├── escrow.service.js        # Cycle de vie de l'escrow (hold / release / refund)
│   ├── wallet.service.js        # Portefeuille (crédit, débit, solde, ledger)
│   ├── withdrawal.service.js    # Retraits + workflow PawaPay
│   ├── payment.service.js       # Initiation d'un paiement client
│   ├── ledger.service.js        # Écriture du registre comptable
│   └── pawapay.service.js       # Client HTTP PawaPay (deposit / payout / status)
├── webhooks/         # Handlers des webhooks PawaPay
│   ├── pawapay-deposit.webhook.js
│   ├── pawapay-payout.webhook.js
│   └── pawapay-refund.webhook.js
├── controllers/      # Contrôleurs HTTP (Express)
├── routes/           # Définitions de routes Express
├── jobs/             # Tâches automatiques (cron-like)
│   ├── payout.job.js           # Soumet les retraits en attente + refresh PawaPay
│   ├── escrow-release.job.js   # Sécurise la libération d'escrow post-livraison
│   └── scheduler.js            # Démarrage / arrêt du scheduler
└── dto/              # Validation / normalisation des payloads HTTP et webhooks
```

## Flux principal

```
Client
  │
  ▼ POST /api/orders/:orderId/pay
Payment.service.initiate()
  │
  ▼ PawaPay /deposits
... (attente)
  │
  ▼ Webhook /webhooks/pawapay/deposits (COMPLETED)
PawapayDepositWebhook
  │
  ▼ paiement.statut = 'valide'
Escrow.service.hold()       # crée escrows + crédite wallet plateforme
  │
  ▼ sous-commande livrée
Escrow.service.release()    # débite plateforme, crédite marchand + livreur
  │
  ▼ commissions conservées sur le wallet plateforme
  │
Client / Marchand / Livreur demandent un retrait
  │
  ▼ POST /api/payouts
Withdrawal.service.createRequest()
  │
  ▼ PawaPayJob (auto) : PawaPay /payouts
... (attente)
  │
  ▼ Webhook /webhooks/pawapay/payments (COMPLETED)
Withdrawal.service.completeWithdrawal()    # débite wallet + écrit ledger
```

## Tables principales

| Table | Rôle |
|-------|------|
| `portefeuilles` | Solde de chaque acteur (client, marchand, livreur, plateforme) |
| `transactions_portefeuille` | Mouvements crédit / débit sur un portefeuille |
| `ledger_entries` | Registre comptable par portefeuille (audit) |
| `escrows` | Cycle de vie d'un paiement bloqué (par sous-commande) |
| `withdrawals` | Demandes de retrait vers Mobile Money |
| `pawapay_payouts` | Journal des appels sortants à l'API PawaPay |
| `paiements` | Paiements client (avec `pawapay_deposit_id`) |

## Moteur de commission

`payments/services/commission.service.js` calcule la répartition à partir de :

- `etablissement.commission_pct` (restaurant / boutique) — si défini, utilisé tel quel
- `entrepriseLogistique.commission_pct` — idem pour les frais de livraison
- `parametres_systeme.default_sale_commission_percent` (fallback)
- `parametres_systeme.default_delivery_commission_percent` (fallback)

Le moteur est **purement fonctionnel** : on lui passe un input, il renvoie un breakdown immutable. Pour modifier les taux, il suffit de changer les paramètres plateforme ou la valeur `commission_pct` de l'établissement.

## Webhooks PawaPay

Trois endpoints :

- `POST /webhooks/pawapay/deposits` — paiement client (déclenche l'escrow)
- `POST /webhooks/pawapay/payments` — payout Mobile Money (confirme un retrait)
- `POST /webhooks/pawapay/refunds` — remboursement

Callbacks : un callback n'est jamais une preuve suffisante. Le backend vérifie le statut, le montant, la devise et l'identifiant auprès de l'API PawaPay avant de valider ou d'échouer une opération. Si des en-têtes de signature officiels sont présents (`Signature`, `Signature-Input`, `Content-Digest` — RFC 9421, ECDSA P-256), ils sont vérifiés avec `PAWAPAY_CALLBACK_PUBLIC_KEY`. L'ancien HMAC (`X-PawaPay-Signature`, `PAWAPAY_WEBHOOK_SECRET`) reste optionnel et n'est pas le protocole officiel.

## Jobs automatiques

| Job | Intervalle par défaut | Rôle |
|-----|----------------------|------|
| `payoutJob` | 30 s | Soumet les retraits en attente, rafraîchit les payouts en vol |
| `escrowReleaseJob` | 60 s | Sécurise la libération d'escrow si la livraison a eu lieu |

Variables d'environnement :
- `PAYMENTS_SCHEDULER=0` — désactive les jobs
- `PAYOUT_JOB_INTERVAL_MS=30000`
- `ESCROW_JOB_INTERVAL_MS=60000`
- `ORDER_EXPIRY_JOB_INTERVAL_MS=30000`
- `PAYOUT_AUTO_ENABLED=0` — désactive la soumission auto (l'admin doit approuver)
- `ESCROW_AUTO_RELEASE=0` — désactive la libération auto
- `ORDER_EXPIRY_ENABLED=0` — désactive l'expiration automatique des commandes

## Configuration — référence unique

Le modèle officiel est `.env.example`. Les noms ci-dessous sont définitifs et
identiques dans `.env`, `.env.example` et `render.yaml`.

### PawaPay

| Variable | Utilisation | Défaut |
|----------|-------------|--------|
| `PAWAPAY_MODE` | `mock`, `sandbox` ou `live` | `mock` |
| `PAWAPAY_API_BASE` | URL de l'environnement choisi : `https://api.sandbox.pawapay.io` (sandbox) ou `https://api.pawapay.io` (live) | URL du mode |
| `PAWAPAY_SANDBOX_API_KEY` | Token Sandbox (mode `sandbox` uniquement) | — |
| `PAWAPAY_LIVE_API_KEY` | Token production (mode `live` uniquement) | — |
| `PAWAPAY_CALLBACK_PUBLIC_KEY` | Clé publique PEM pour les callbacks signés RFC 9421 | — (facultatif) |
| `PAWAPAY_WEBHOOK_SECRET` | Ancien mécanisme HMAC, uniquement si nécessaire et compatible | — (facultatif) |

Règles des trois modes :

- `mock` : simulation locale. Aucun appel réseau vers PawaPay (ni URL ni token utilisés).
- `sandbox` : uniquement `https://api.sandbox.pawapay.io` avec `PAWAPAY_SANDBOX_API_KEY`.
- `live` : uniquement `https://api.pawapay.io` avec `PAWAPAY_LIVE_API_KEY`.

Validations : si l'URL ou le token ne correspond pas au mode, la configuration
est invalide et aucun appel réseau n'est fait. Un token de l'autre environnement
ne peut pas remplacer le token du mode courant.

### Migration depuis les anciens noms

Les anciens noms restent lus temporairement par le code, avec un avertissement
dans les logs. Ils ne doivent plus apparaître dans `.env`, `.env.example` ni
Render :

| Ancien nom | Noms définitifs |
|------------|-----------------|
| `PAYMENT_MODE` (`test`/`mock`/`dev` → `mock`) | `PAWAPAY_MODE` |
| `PAWAPAY_BASE_URL` | `PAWAPAY_API_BASE` |
| `PAWAPAY_API_KEY` | `PAWAPAY_SANDBOX_API_KEY` (sandbox) ou `PAWAPAY_LIVE_API_KEY` (live) |

Règles de migration :

- `PAYMENT_MODE` est utilisé si `PAWAPAY_MODE` est absent. S'ils sont tous les deux définis avec des modes différents, la configuration est invalide.
- `PAWAPAY_BASE_URL` est utilisé si `PAWAPAY_API_BASE` est absent. S'ils diffèrent, la configuration est invalide.
- `PAWAPAY_API_KEY` seul devient le token du mode courant. S'il est défini avec le token du mode courant, la configuration est invalide.
- En mode `mock`, `PAWAPAY_API_KEY` est ignoré.

### Configuration Render

Render ne charge pas `.env` automatiquement. Recopier les variables une par une
dans **Render → Environment** (ou à l'import de `render.yaml`).

Variables à définir dans Render :

| Variable | Valeur / source |
|----------|-----------------|
| `NODE_ENV` | `production` |
| `PORT` | `3000` |
| `SUPABASE_URL` | URL du projet Supabase |
| `SUPABASE_SECRET_KEY` | clé secrète serveur (secret) |
| `SUPABASE_STORAGE_BUCKET` | `public` |
| `CORS_ORIGINS` | origines web autorisées, séparées par des virgules |
| `OTP_TEST_MODE` | `1` sans Twilio, `0` avec Twilio (en production, limité aux numéros de `OTP_TEST_PHONES`) |
| `OTP_TEST_PHONES` | numéros autorisés au mode test en production (E.164, virgules) |
| `ENTERPRISE_AUTO_APPROVE` | `0` en production |
| `EXPO_ACCESS_TOKEN` | token Expo (secret, optionnel) |
| `TWILIO_ACCOUNT_SID` | secret, si Twilio actif |
| `TWILIO_AUTH_TOKEN` | secret, si Twilio actif |
| `TWILIO_MESSAGING_SERVICE_SID` | secret, si Twilio actif |
| `TWILIO_FROM_NUMBER` | secret, si Twilio actif |
| `PAWAPAY_MODE` | `sandbox` pour tester, `live` en production |
| `PAWAPAY_API_BASE` | URL correspondant exactement au mode |
| `PAWAPAY_SANDBOX_API_KEY` | token Sandbox (secret) |
| `PAWAPAY_LIVE_API_KEY` | token production (secret) |
| `PAWAPAY_CALLBACK_PUBLIC_KEY` | clé publique PEM (facultatif) |
| `PAWAPAY_WEBHOOK_SECRET` | secret HMAC historique (facultatif) |
| `GOLIVRA_PLATFORM_USER_ID` | identifiant admin du wallet plateforme |
| `GOLIVRA_PLATFORM_EMAIL` | `golivra@gmail.com` |
| `PAYMENTS_SCHEDULER` | `1` |
| `PAYOUT_AUTO_ENABLED` | `1` |
| `ESCROW_AUTO_RELEASE` | `1` |
| `ORDER_EXPIRY_ENABLED` | `1` |
| `OBSERVABILITY_SCHEDULER` | `1` |

Anciens noms à supprimer de Render s'ils existent : `PAYMENT_MODE`,
`PAWAPAY_BASE_URL`, `PAWAPAY_API_KEY`.

### Autres variables de paiement

| Variable | Description | Défaut |
|----------|-------------|--------|
| `GOLIVRA_PLATFORM_USER_ID` | Utilisateur admin du wallet plateforme | — |
| `GOLIVRA_PLATFORM_EMAIL` | E-mail du wallet plateforme | `golivra@gmail.com` |
| `MIN_RETRAIT_FCFA` | Montant minimum de retrait | `500` |
| `PAYOUT_MAX_FCFA` | Plafond de retrait | `5_000_000` |
| `PAYOUT_RETRY_MAX` | Nombre max de tentatives | `3` |
| `PAYOUT_AUTO_ENABLED` | Active le payout auto | `1` |
| `ESCROW_AUTO_RELEASE` | Active la libération auto | `1` |
| `PAYMENTS_SCHEDULER` | Active les jobs paiements | `1` |
| `PAYOUT_JOB_INTERVAL_MS` | Intervalle du job payout | `30000` |
| `ESCROW_JOB_INTERVAL_MS` | Intervalle du job escrow | `60000` |
| `ORDER_EXPIRY_ENABLED` | Active l'expiration des commandes | `1` |
| `ORDER_EXPIRY_JOB_INTERVAL_MS` | Intervalle du job d'expiration | `30000` |

## Migration SQL

Exécuter une seule fois dans Supabase SQL Editor :

```
sql/amendments-payments-refactor.sql
```

Cette migration :
1. Crée les types ENUM (`escrow_statut`, `withdrawal_statut`, etc.)
2. Ajoute des colonnes à `paiements` (`pawapay_deposit_id`, `escrow_id`, etc.)
3. Crée les tables `escrows`, `withdrawals`, `pawapay_payouts`, `ledger_entries`
4. Insère les paramètres plateforme par défaut
5. Crée la vue `v_escrows_resume`

## Rétro-compatibilité

Les anciens modules continuent de fonctionner via des wrappers :

- `services/wallet.service.js` → délègue à `payments/services/`
- `services/payment.service.js` → délègue à `payments/services/`
- `controllers/payment.controller.js` → délègue à `payments/services/`
- `controllers/wallet.controller.js` → délègue à `payments/services/`
- `controllers/pawapay-webhook.controller.js` → délègue à `payments/webhooks/`
- Ancien webhook `/webhooks/pawapay/*` → conservé comme `/webhooks/pawapay-legacy/*`

Les nouvelles routes propres sont :
- `GET /api/payouts` — historique des retraits
- `POST /api/payouts` — demande de retrait
- `GET /api/payouts/:id`
- `GET /api/payouts/info` — config publique
- `GET /api/admin/payouts` — admin
- `PATCH /api/admin/payouts/:id/approve|reject`
- `GET /api/admin/wallet/platform` — wallet plateforme (escrow, commissions, etc.)
- `GET /api/admin/escrows` — escrows en cours
- `GET /api/orders/:orderId/payment-status` — statut du paiement d'une commande
