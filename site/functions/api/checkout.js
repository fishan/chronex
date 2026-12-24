/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

// Cloudflare Pages Function: POST /api/checkout
// Creates a Stripe Checkout Session for Commercial (1 seat) or Team (5+ seats) subscriptions
// with regional PPP pricing and automatic B2B tax ID collection.
// Required Cloudflare Pages env var:
//   STRIPE_SECRET_KEY = sk_live_... (or sk_test_... for testing)

import { CORS_HEADERS, jsonResponse, resolvePricing } from '../_lib/chronex-billing.js';

const STRIPE_LOCALES = {
  en: 'en',
  ru: 'ru',
  zh: 'zh',
  ja: 'ja',
  fr: 'fr',
  de: 'de',
  es: 'es',
  pt: 'pt-BR',
  it: 'it',
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const stripeKey = env.STRIPE_SECRET_KEY;
  if (!stripeKey) {
    return jsonResponse(
      { ok: false, error: 'Stripe checkout is not configured yet. Please contact chronexplorer@gmail.com.' },
      503
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const plan = body.plan === 'team' ? 'team' : 'commercial';
  const billing = body.billing === 'monthly' ? 'monthly' : 'yearly';
  const lang = (body.lang || 'en').toString().toLowerCase().split('-')[0];
  let seats = parseInt(body.seats || '1', 10);
  if (Number.isNaN(seats)) seats = plan === 'team' ? 5 : 1;
  seats = plan === 'team' ? Math.max(5, Math.min(500, seats)) : 1;

  const country = (request.cf && request.cf.country) || '';
  const pricing = resolvePricing(plan, billing, lang, country);
  const reqUrl = new URL(request.url);
  const host = reqUrl.hostname.toLowerCase();
  const isTrustedOrigin =
    host === 'chronexplorer.dev' ||
    host === 'www.chronexplorer.dev' ||
    host.endsWith('.pages.dev') ||
    host === 'localhost' ||
    host === '127.0.0.1';
  const origin = isTrustedOrigin ? reqUrl.origin : 'https://chronexplorer.dev';

  const productName =
    plan === 'team'
      ? `Chronex Team License (${billing === 'monthly' ? 'Monthly' : 'Yearly'})`
      : `Chronex Commercial License (${billing === 'monthly' ? 'Monthly' : 'Yearly'})`;

  const productDesc =
    plan === 'team'
      ? `Multi-seat offline Ed25519 license key for VS Code (${seats} seats)`
      : 'Offline Ed25519 license key for VS Code (1 seat · zero telemetry)';

  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  // Stripe Managed Payments (Merchant of Record): Stripe handles global VAT/Sales Tax & compliance.
  if (env.STRIPE_MANAGED_PAYMENTS !== 'false') {
    params.set('managed_payments[enabled]', 'true');
  }
  params.set('line_items[0][price_data][currency]', pricing.currency);
  params.set('line_items[0][price_data][unit_amount]', String(pricing.unitAmount));
  params.set('line_items[0][price_data][tax_behavior]', 'exclusive');
  params.set('line_items[0][price_data][recurring][interval]', pricing.interval);
  params.set('line_items[0][price_data][product_data][name]', productName);
  params.set('line_items[0][price_data][product_data][description]', productDesc);
  params.set('line_items[0][price_data][product_data][tax_code]', 'txcd_10103001');
  params.set('line_items[0][quantity]', String(seats));

  params.set('allow_promotion_codes', 'true');
  params.set('tax_id_collection[enabled]', 'true');
  params.set('billing_address_collection', 'auto');
  params.set('locale', STRIPE_LOCALES[pricing.lang] || 'auto');

  // Attach metadata to both the Checkout Session and the resulting Subscription
  // so both checkout.session.completed and recurring invoice.paid webhooks have full context.
  params.set('metadata[plan]', plan);
  params.set('metadata[billing]', billing);
  params.set('metadata[seats]', String(seats));
  params.set('metadata[lang]', pricing.lang);
  params.set('metadata[country]', pricing.country);
  params.set('metadata[tier]', pricing.tier);

  params.set('subscription_data[metadata][plan]', plan);
  params.set('subscription_data[metadata][billing]', billing);
  params.set('subscription_data[metadata][seats]', String(seats));
  params.set('subscription_data[metadata][lang]', pricing.lang);
  params.set('subscription_data[metadata][country]', pricing.country);
  params.set('subscription_data[metadata][tier]', pricing.tier);

  params.set('success_url', `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`);
  params.set('cancel_url', `${origin}/#pricing`);

  try {
    const stripeResp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const data = await stripeResp.json();
    if (!stripeResp.ok || !data.url) {
      const msg = (data && data.error && data.error.message) || 'Stripe session creation failed';
      return jsonResponse({ ok: false, error: msg }, 502);
    }

    return jsonResponse({ ok: true, url: data.url, sessionId: data.id });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : 'Checkout error' }, 500);
  }
}
