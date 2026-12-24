/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

// Cloudflare Pages Function: GET /api/license-from-session?session_id=cs_...
// Verifies a completed Stripe Checkout Session and immediately signs & returns
// the offline Ed25519 license key for display on success.html.
// Required Cloudflare Pages env vars:
//   STRIPE_SECRET_KEY
//   LICENSE_PRIVATE_KEY_PEM

import {
  CORS_HEADERS,
  jsonResponse,
  issueLicenseFromMetadata,
  computeLicenseJti,
  isJtiRevokedInKv,
} from '../_lib/chronex-billing.js';

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context) {
  const { request, env } = context;

  const stripeKey = env.STRIPE_SECRET_KEY;
  const privatePem = env.LICENSE_PRIVATE_KEY_PEM;
  if (!stripeKey || !privatePem) {
    return jsonResponse({ ok: false, error: 'License server is not fully configured' }, 503);
  }

  const url = new URL(request.url);
  const sessionId = (url.searchParams.get('session_id') || '').trim();
  if (!sessionId || !/^cs_[a-zA-Z0-9_]+$/.test(sessionId)) {
    return jsonResponse({ ok: false, error: 'Invalid or missing session_id' }, 400);
  }

  try {
    const stripeResp = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${stripeKey}`,
        },
      }
    );

    const session = await stripeResp.json();
    if (!stripeResp.ok) {
      const msg = (session && session.error && session.error.message) || 'Unable to verify checkout session';
      return jsonResponse({ ok: false, error: msg }, 404);
    }

    const isPaid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
    if (!isPaid) {
      return jsonResponse(
        { ok: false, pending: true, error: 'Payment is still processing. Please refresh in a few seconds.' },
        202
      );
    }

    const meta = session.metadata || {};
    const customer = session.customer_details || {};
    const email = (customer.email || session.customer_email || '').trim();
    const licensee = (customer.name || email || 'Chronex Customer').trim();
    // Anchor license expiry strictly to the original Checkout Session creation time
    // so replaying an old session_id can never extend license validity past the paid period.
    const baseMs =
      typeof session.created === 'number' && session.created > 0
        ? session.created * 1000
        : Date.now();
    const piId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
    const jti = await computeLicenseJti(piId ? 'pi' : 'cs', piId || session.id);

    if (jti && (await isJtiRevokedInKv(env.CHRONEX_STATS, jti))) {
      return jsonResponse(
        { ok: false, revoked: true, error: 'This license was revoked due to a refund or chargeback.' },
        403
      );
    }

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

    return jsonResponse({
      ok: true,
      licenseKey,
      payload,
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : 'Verification failed' }, 500);
  }
}
