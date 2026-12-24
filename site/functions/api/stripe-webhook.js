/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

// Cloudflare Pages Function: POST /api/stripe-webhook
// Verifies Stripe webhook signatures, issues offline Ed25519 license keys on
// checkout.session.completed and recurring invoice.paid, emails keys via Resend,
// and increments optional CHRONEX_STATS KV counters.
// Required Cloudflare Pages env vars:
//   STRIPE_WEBHOOK_SECRET   = whsec_...
//   LICENSE_PRIVATE_KEY_PEM = PKCS8 Ed25519 private key PEM
//   STRIPE_SECRET_KEY       = sk_live_... (used if invoice renewal needs subscription metadata lookup)
//   RESEND_API_KEY          = re_... (emails license key to customer)

import {
  jsonResponse,
  issueLicenseFromMetadata,
  verifyStripeWebhookSignature,
  sendLicenseEmail,
  sanitizeLang,
  computeLicenseJti,
  recordRevocationInKv,
} from '../_lib/chronex-billing.js';

async function bumpCounter(kv, key) {
  if (!kv) return;
  try {
    const cur = parseInt((await kv.get(key)) || '0', 10) || 0;
    await kv.put(key, String(cur + 1));
  } catch {
    // Non-critical stats counter
  }
}

async function fetchSubscriptionMeta(stripeKey, subscriptionId) {
  if (!stripeKey || !subscriptionId) return {};
  try {
    const resp = await fetch(
      `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { headers: { Authorization: `Bearer ${stripeKey}` } }
    );
    if (!resp.ok) return {};
    const sub = await resp.json();
    return sub && sub.metadata ? sub.metadata : {};
  } catch {
    return {};
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
  const privatePem = env.LICENSE_PRIVATE_KEY_PEM;
  if (!webhookSecret || !privatePem) {
    return jsonResponse({ ok: false, error: 'Webhook is not configured' }, 503);
  }

  const rawBody = await request.text();
  const sigHeader = request.headers.get('Stripe-Signature') || '';

  const valid = await verifyStripeWebhookSignature(rawBody, sigHeader, webhookSecret);
  if (!valid) {
    return jsonResponse({ ok: false, error: 'Invalid Stripe signature' }, 400);
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON payload' }, 400);
  }

  const kv = env.CHRONEX_STATS;

  // Idempotency / replay guard for Stripe webhook retries (7-day TTL)
  const eventKey = typeof event?.id === 'string' && event.id ? `evt:${event.id}` : null;
  if (kv && eventKey) {
    try {
      const seen = await kv.get(eventKey);
      if (seen) {
        return jsonResponse({ ok: true, duplicate: true, event: event.type });
      }
    } catch {
      // Proceed if KV check transiently fails
    }
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data && event.data.object;
      if (!session) return jsonResponse({ ok: true, ignored: true });

      const isPaid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
      if (!isPaid) return jsonResponse({ ok: true, skipped: 'unpaid' });

      const meta = session.metadata || {};
      const customer = session.customer_details || {};
      const email = (customer.email || session.customer_email || '').trim();
      const licensee = (customer.name || email || 'Chronex Customer').trim();
      const baseMs =
        typeof session.created === 'number' && session.created > 0
          ? session.created * 1000
          : Date.now();
      const safeLang = sanitizeLang(meta.lang);
      const piId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
      const jti = await computeLicenseJti(piId ? 'pi' : 'cs', piId || session.id);

      const { licenseKey, payload } = await issueLicenseFromMetadata(
        privatePem,
        {
          plan: meta.plan || 'commercial',
          billing: meta.billing || 'yearly',
          seats: meta.seats || '1',
          email,
          licensee,
        },
        { baseMs, jti }
      );

      const emailed = await sendLicenseEmail(env, {
        to: email,
        licensee: payload.licensee,
        plan: payload.plan,
        seats: payload.seats,
        expiresAt: payload.expiresAt,
        licenseKey,
        lang: safeLang,
      });

      await Promise.all([
        bumpCounter(kv, 'paid_licenses:total'),
        bumpCounter(kv, `paid_licenses:plan:${payload.plan}`),
        bumpCounter(kv, `paid_licenses:lang:${safeLang}`),
        kv && eventKey ? kv.put(eventKey, '1', { expirationTtl: 604800 }).catch(() => {}) : Promise.resolve(),
      ]);

      return jsonResponse({ ok: true, event: event.type, emailed });
    }

    if (event.type === 'invoice.paid') {
      const invoice = event.data && event.data.object;
      if (!invoice) return jsonResponse({ ok: true, ignored: true });

      // Initial subscription invoice is already fulfilled by checkout.session.completed.
      if (invoice.billing_reason === 'subscription_create') {
        return jsonResponse({ ok: true, skipped: 'initial_invoice' });
      }

      let meta =
        (invoice.subscription_details && invoice.subscription_details.metadata) ||
        (invoice.lines &&
          invoice.lines.data &&
          invoice.lines.data[0] &&
          invoice.lines.data[0].metadata) ||
        {};

      if (!meta.plan && invoice.subscription) {
        meta = await fetchSubscriptionMeta(env.STRIPE_SECRET_KEY, invoice.subscription);
      }

      const email = (invoice.customer_email || '').trim();
      const licensee = (invoice.customer_name || email || 'Chronex Customer').trim();
      const baseMs =
        typeof invoice.created === 'number' && invoice.created > 0
          ? invoice.created * 1000
          : Date.now();
      const safeLang = sanitizeLang(meta.lang);
      const piId = typeof invoice.payment_intent === 'string' ? invoice.payment_intent : invoice.payment_intent?.id;
      const jti = await computeLicenseJti(piId ? 'pi' : 'inv', piId || invoice.id);

      const { licenseKey, payload } = await issueLicenseFromMetadata(
        privatePem,
        {
          plan: meta.plan || 'commercial',
          billing: meta.billing || 'yearly',
          seats: meta.seats || '1',
          email,
          licensee,
        },
        { baseMs, jti }
      );

      const emailed = await sendLicenseEmail(env, {
        to: email,
        licensee: payload.licensee,
        plan: payload.plan,
        seats: payload.seats,
        expiresAt: payload.expiresAt,
        licenseKey,
        lang: safeLang,
      });

      await Promise.all([
        bumpCounter(kv, 'paid_licenses:renewals'),
        kv && eventKey ? kv.put(eventKey, '1', { expirationTtl: 604800 }).catch(() => {}) : Promise.resolve(),
      ]);

      return jsonResponse({ ok: true, event: event.type, emailed });
    }

    if (
      event.type === 'charge.refunded' ||
      event.type === 'charge.dispute.created' ||
      event.type === 'charge.dispute.funds_withdrawn'
    ) {
      const obj = event.data && event.data.object;
      if (!obj) return jsonResponse({ ok: true, ignored: true });
      if (event.type === 'charge.refunded' && !obj.refunded && !(Number(obj.amount_refunded) > 0)) {
        return jsonResponse({ ok: true, skipped: 'not_refunded' });
      }
      const piId = typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id;
      const jti = await computeLicenseJti('pi', piId);
      const revoked = jti ? await recordRevocationInKv(kv, jti) : false;

      await Promise.all([
        revoked ? bumpCounter(kv, 'paid_licenses:revoked') : Promise.resolve(),
        kv && eventKey ? kv.put(eventKey, '1', { expirationTtl: 604800 }).catch(() => {}) : Promise.resolve(),
      ]);

      return jsonResponse({ ok: true, event: event.type, revoked, revokedJti: jti });
    }

    return jsonResponse({ ok: true, ignored: event.type });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : 'Webhook handler failed' }, 500);
  }
}
