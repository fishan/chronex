/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  verifyStripeWebhookSignature,
  issueLicenseFromMetadata,
  sanitizeLang,
  computeLicenseJti,
  resetInMemoryRateLimits,
} from '../../site/functions/_lib/chronex-billing.js';
import { onRequestGet as licenseFromSessionGet } from '../../site/functions/api/license-from-session.js';
import { onRequestPost as stripeWebhookPost } from '../../site/functions/api/stripe-webhook.js';
import { onRequestPost as licenseFreePost } from '../../site/functions/api/license-free.js';
import { onRequestPost as feedbackPost } from '../../site/functions/api/feedback.js';
import { onRequestPost as checkoutPost } from '../../site/functions/api/checkout.js';
import { onRequestGet as revocationsGet } from '../../site/functions/api/revocations.js';

function createEphemeralEd25519Keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
  };
}

function signStripeHeader(rawBody, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    async get(k) {
      return store.has(k) ? store.get(k) : null;
    },
    async put(k, v) {
      store.set(k, String(v));
    },
  };
}

suite('Cloudflare Billing & API Security Suite', () => {
  const { privatePem, publicKey } = createEphemeralEd25519Keypair();
  const originalFetch = globalThis.fetch;

  teardown(() => {
    globalThis.fetch = originalFetch;
    resetInMemoryRateLimits();
  });

  test('verifyStripeWebhookSignature validates fresh HMAC-SHA256 and rejects tampering or replays >5m', async () => {
    const secret = 'whsec_test_secret_123456';
    const rawBody = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });

    const validHeader = signStripeHeader(rawBody, secret);
    assert.equal(await verifyStripeWebhookSignature(rawBody, validHeader, secret), true);

    // Tampered body must fail
    assert.equal(await verifyStripeWebhookSignature(rawBody + ' ', validHeader, secret), false);

    // Wrong secret must fail
    assert.equal(await verifyStripeWebhookSignature(rawBody, validHeader, 'whsec_wrong'), false);

    // Replay timestamp older than 5 minutes (600s ago) must fail
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const staleHeader = signStripeHeader(rawBody, secret, oldTs);
    assert.equal(await verifyStripeWebhookSignature(rawBody, staleHeader, secret), false);
  });

  test('/api/license-from-session rejects unpaid sessions even when status === "complete"', async () => {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: 'cs_test_unpaid123',
          status: 'complete',
          payment_status: 'unpaid',
          created: Math.floor(Date.now() / 1000),
          metadata: { plan: 'commercial', billing: 'monthly', seats: '1' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const req = new Request('https://chronexplorer.dev/api/license-from-session?session_id=cs_test_unpaid123');
    const resp = await licenseFromSessionGet({
      request: req,
      env: { STRIPE_SECRET_KEY: 'sk_test_x', LICENSE_PRIVATE_KEY_PEM: privatePem },
    });
    const body = await resp.json();

    assert.equal(resp.status, 202);
    assert.equal(body.ok, false);
    assert.equal(body.licenseKey, undefined, 'Unpaid session must NEVER receive a signed license key');
  });

  test('/api/license-from-session anchors expiry strictly to session.created (blocks replay renewal)', async () => {
    // Session created 180 days ago for a monthly (35-day) plan -> replaying it today must return an already-expired key
    const created180DaysAgoSec = Math.floor((Date.now() - 180 * 24 * 60 * 60 * 1000) / 1000);
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: 'cs_test_oldsession99',
          status: 'complete',
          payment_status: 'paid',
          created: created180DaysAgoSec,
          customer_details: { email: 'buyer@example.com', name: 'Buyer' },
          metadata: { plan: 'commercial', billing: 'monthly', seats: '1' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const req = new Request('https://chronexplorer.dev/api/license-from-session?session_id=cs_test_oldsession99');
    const resp = await licenseFromSessionGet({
      request: req,
      env: { STRIPE_SECRET_KEY: 'sk_test_x', LICENSE_PRIVATE_KEY_PEM: privatePem },
    });
    const body = await resp.json();

    assert.equal(resp.status, 200);
    assert.equal(body.ok, true);
    assert.ok(body.licenseKey.startsWith('CHX1.'));

    // Verify cryptographic signature and confirm expiresAt is strictly anchored in the past (not extended from Date.now())
    const [, payloadB64, sigB64] = body.licenseKey.split('.');
    const sigOk = crypto.verify(null, Buffer.from(payloadB64), publicKey, Buffer.from(sigB64, 'base64url'));
    assert.equal(sigOk, true, 'Issued Ed25519 signature must verify');
    assert.ok(Date.parse(body.payload.expiresAt) < Date.now(), 'Replaying an old session_id must NOT extend expiry into the future');
  });

  test('/api/license-from-session rejects malformed or traversal session_id', async () => {
    for (const badId of ['', '../evil', 'cs_test?foo=bar', 'not_a_cs_id']) {
      const req = new Request(`https://chronexplorer.dev/api/license-from-session?session_id=${encodeURIComponent(badId)}`);
      const resp = await licenseFromSessionGet({
        request: req,
        env: { STRIPE_SECRET_KEY: 'sk_test_x', LICENSE_PRIVATE_KEY_PEM: privatePem },
      });
      assert.equal(resp.status, 400, `Expected 400 for bad session_id="${badId}"`);
    }
  });

  test('/api/stripe-webhook deduplicates duplicate event.id deliveries via KV', async () => {
    const secret = 'whsec_dedup_test';
    const kv = createMemoryKv();
    let emailCalls = 0;

    globalThis.fetch = async (url) => {
      if (String(url).includes('api.resend.com')) {
        emailCalls++;
        return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const eventBody = JSON.stringify({
      id: 'evt_unique_42',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_1',
          payment_status: 'paid',
          created: Math.floor(Date.now() / 1000),
          customer_details: { email: 'alice@example.com', name: 'Alice' },
          metadata: { plan: 'commercial', billing: 'yearly', seats: '1', lang: '../../badlang' },
        },
      },
    });
    const sig = signStripeHeader(eventBody, secret);
    const env = {
      STRIPE_WEBHOOK_SECRET: secret,
      LICENSE_PRIVATE_KEY_PEM: privatePem,
      RESEND_API_KEY: 're_test',
      CHRONEX_STATS: kv,
    };

    const r1 = await stripeWebhookPost({
      request: new Request('https://chronexplorer.dev/api/stripe-webhook', {
        method: 'POST',
        headers: { 'Stripe-Signature': sig },
        body: eventBody,
      }),
      env,
    });
    const b1 = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(b1.ok, true);
    assert.equal(emailCalls, 1);
    assert.equal(kv.store.get('paid_licenses:total'), '1');
    assert.equal(kv.store.get('paid_licenses:lang:other'), '1', 'Unsanitized lang must map to "other"');
    assert.equal(kv.store.has('paid_licenses:lang:../../badlang'), false);

    // Second identical webhook delivery (Stripe retry) must be ignored
    const r2 = await stripeWebhookPost({
      request: new Request('https://chronexplorer.dev/api/stripe-webhook', {
        method: 'POST',
        headers: { 'Stripe-Signature': sig },
        body: eventBody,
      }),
      env,
    });
    const b2 = await r2.json();
    assert.equal(r2.status, 200);
    assert.equal(b2.duplicate, true);
    assert.equal(emailCalls, 1, 'Duplicate webhook must NOT send a second email');
    assert.equal(kv.store.get('paid_licenses:total'), '1', 'Duplicate webhook must NOT double-count stats');
  });

  test('/api/license-free whitelists KV language and country keys against key-space pollution', async () => {
    const kv = createMemoryKv();
    const waitPromises = [];
    const req = new Request('https://chronexplorer.dev/api/license-free', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'u@example.com\r\nBcc:evil@x.com', language: 'junk_lang_999' }),
    });
    Object.defineProperty(req, 'cf', { value: { country: 'INVALID_CC' } });

    const resp = await licenseFreePost({
      request: req,
      env: { LICENSE_PRIVATE_KEY_PEM: privatePem, CHRONEX_STATS: kv },
      waitUntil: (p) => waitPromises.push(p),
    });
    await Promise.all(waitPromises);
    const body = await resp.json();

    assert.equal(resp.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.payload.email.includes('\r'), false);
    assert.equal(body.payload.email.includes('\n'), false);
    assert.equal(kv.store.get('free_licenses:lang:other'), '1');
    assert.equal(kv.store.get('free_licenses:country:XX'), '1');
    assert.equal(kv.store.has('free_licenses:lang:junk_lang_999'), false);
    assert.equal(sanitizeLang('pt-BR'), 'pt');
    assert.equal(sanitizeLang('unknown'), 'other');
  });

  test('/api/feedback strips CRLF headers and truncates oversized metadata', async () => {
    let sentPayload = null;
    globalThis.fetch = async (_url, init) => {
      sentPayload = JSON.parse(init.body);
      return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
    };

    const hugeMeta = { blob: 'X'.repeat(10000) };
    const req = new Request('https://chronexplorer.dev/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: 'bug',
        email: 'user@example.com\r\nBcc: attacker@evil.com',
        source: 'vscode\r\nX-Injected: yes',
        message: 'Testing feedback sanitization',
        meta: hugeMeta,
      }),
    });

    const resp = await feedbackPost({ request: req, env: { RESEND_API_KEY: 're_test' } });
    assert.equal(resp.status, 200);
    assert.ok(sentPayload);
    assert.equal(/[\r\n]/.test(sentPayload.subject), false, 'Email subject must never contain CRLF');
    assert.equal(/[\r\n]/.test(sentPayload.reply_to), false, 'Reply-To must never contain CRLF');
    assert.ok(sentPayload.text.length < 3000, 'Oversized meta JSON must be truncated');
    assert.ok(sentPayload.text.includes('…(truncated)'));
  });

  test('issueLicenseFromMetadata clamps seats to [1..500]', async () => {
    const { payload: low } = await issueLicenseFromMetadata(privatePem, { plan: 'team', seats: '-50' });
    const { payload: high } = await issueLicenseFromMetadata(privatePem, { plan: 'team', seats: '99999' });
    assert.equal(low.seats, 1);
    assert.equal(high.seats, 500);
  });

  test('/api/checkout pins success_url/cancel_url to trusted origin (blocks untrusted Host redirect)', async () => {
    let stripeBody = '';
    globalThis.fetch = async (_url, init) => {
      stripeBody = String(init.body || '');
      return new Response(JSON.stringify({ id: 'cs_test_ok', url: 'https://checkout.stripe.com/pay/cs_test_ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const req = new Request('https://evil-phishing.example.com/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: 'commercial', billing: 'monthly', lang: 'en' }),
    });
    const resp = await checkoutPost({ request: req, env: { STRIPE_SECRET_KEY: 'sk_test_x' } });
    assert.equal(resp.status, 200);
    const params = new URLSearchParams(stripeBody);
    assert.ok(params.get('success_url').startsWith('https://chronexplorer.dev/success.html'), 'Untrusted origin must fall back to https://chronexplorer.dev');
    assert.equal(params.get('cancel_url'), 'https://chronexplorer.dev/#pricing');
  });

  test('/api/feedback enforces per-IP KV rate limit (5 per window, 6th returns 429)', async () => {
    const kv = createMemoryKv();
    globalThis.fetch = async () => new Response(JSON.stringify({ id: 'ok' }), { status: 200 });

    for (let i = 1; i <= 5; i++) {
      const req = new Request('https://chronexplorer.dev/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
        body: JSON.stringify({ topic: 'other', message: `hello ${i}` }),
      });
      const resp = await feedbackPost({ request: req, env: { RESEND_API_KEY: 're_test', CHRONEX_STATS: kv } });
      assert.equal(resp.status, 200, `Request #${i} should succeed`);
    }

    const blockedReq = new Request('https://chronexplorer.dev/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
      body: JSON.stringify({ topic: 'other', message: 'hello 6' }),
    });
    const blockedResp = await feedbackPost({ request: blockedReq, env: { RESEND_API_KEY: 're_test', CHRONEX_STATS: kv } });
    assert.equal(blockedResp.status, 429);
    assert.ok(blockedResp.headers.get('Retry-After'));
  });

  test('/api/license-free enforces per-IP KV rate limit (10 per window, 11th returns 429)', async () => {
    const kv = createMemoryKv();
    const waitPromises = [];
    for (let i = 1; i <= 10; i++) {
      const req = new Request('https://chronexplorer.dev/api/license-free', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.20' },
        body: JSON.stringify({ language: 'en' }),
      });
      const resp = await licenseFreePost({
        request: req,
        env: { LICENSE_PRIVATE_KEY_PEM: privatePem, CHRONEX_STATS: kv },
        waitUntil: (p) => waitPromises.push(p),
      });
      assert.equal(resp.status, 200, `Free license request #${i} should succeed`);
    }
    await Promise.all(waitPromises);

    const blockedReq = new Request('https://chronexplorer.dev/api/license-free', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.20' },
      body: JSON.stringify({ language: 'en' }),
    });
    const blockedResp = await licenseFreePost({
      request: blockedReq,
      env: { LICENSE_PRIVATE_KEY_PEM: privatePem, CHRONEX_STATS: kv },
      waitUntil: (p) => waitPromises.push(p),
    });
    assert.equal(blockedResp.status, 429);
    assert.ok(blockedResp.headers.get('Retry-After'));
  });

  test('Stripe charge.refunded revokes license in KV, blocks /api/license-from-session (403), and signs /api/revocations', async () => {
    const secret = 'whsec_refund_test';
    const kv = createMemoryKv();
    const paymentIntentId = 'pi_refund_case_777';
    const expectedJti = await computeLicenseJti('pi', paymentIntentId);
    assert.ok(expectedJti && expectedJti.length === 16);

    const env = {
      STRIPE_SECRET_KEY: 'sk_test_x',
      STRIPE_WEBHOOK_SECRET: secret,
      LICENSE_PRIVATE_KEY_PEM: privatePem,
      RESEND_API_KEY: 're_test',
      CHRONEX_STATS: kv,
    };

    // 1. Before refund: /api/license-from-session issues a key carrying the deterministic jti
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: 'cs_test_refund777',
          status: 'complete',
          payment_status: 'paid',
          payment_intent: paymentIntentId,
          created: Math.floor(Date.now() / 1000),
          customer_details: { email: 'refund@example.com', name: 'Refund User' },
          metadata: { plan: 'commercial', billing: 'yearly', seats: '1' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const beforeResp = await licenseFromSessionGet({
      request: new Request('https://chronexplorer.dev/api/license-from-session?session_id=cs_test_refund777'),
      env,
    });
    const beforeBody = await beforeResp.json();
    assert.equal(beforeResp.status, 200);
    assert.equal(beforeBody.payload.jti, expectedJti);

    // 2. Stripe delivers charge.refunded webhook
    const refundBody = JSON.stringify({
      id: 'evt_refund_777',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_test_777',
          payment_intent: paymentIntentId,
          refunded: true,
          amount_refunded: 4900,
        },
      },
    });
    const refundSig = signStripeHeader(refundBody, secret);
    const hookResp = await stripeWebhookPost({
      request: new Request('https://chronexplorer.dev/api/stripe-webhook', {
        method: 'POST',
        headers: { 'Stripe-Signature': refundSig },
        body: refundBody,
      }),
      env,
    });
    const hookData = await hookResp.json();
    assert.equal(hookResp.status, 200);
    assert.equal(hookData.revoked, true);
    assert.equal(hookData.revokedJti, expectedJti);

    // 3. Re-fetching /api/license-from-session after refund is blocked with 403
    const afterResp = await licenseFromSessionGet({
      request: new Request('https://chronexplorer.dev/api/license-from-session?session_id=cs_test_refund777'),
      env,
    });
    const afterBody = await afterResp.json();
    assert.equal(afterResp.status, 403);
    assert.equal(afterBody.revoked, true);
    assert.equal(afterBody.licenseKey, undefined);

    // 4. GET /api/revocations returns Ed25519-signed list containing expectedJti (zero telemetry)
    const crlResp = await revocationsGet({ env });
    assert.equal(crlResp.status, 200);
    const crl = await crlResp.json();
    assert.equal(crl.version, 1);
    assert.ok(crl.revoked.includes(expectedJti));

    const canonical = JSON.stringify({ version: crl.version, updatedAt: crl.updatedAt, revoked: crl.revoked });
    const sigOk = crypto.verify(null, Buffer.from(canonical), publicKey, Buffer.from(crl.signature, 'base64url'));
    assert.equal(sigOk, true, 'Revocation list Ed25519 signature must verify');

    // Tampering with revoked list invalidates signature
    const tampered = JSON.stringify({ version: crl.version, updatedAt: crl.updatedAt, revoked: [] });
    const tamperedOk = crypto.verify(null, Buffer.from(tampered), publicKey, Buffer.from(crl.signature, 'base64url'));
    assert.equal(tamperedOk, false, 'Tampered revocation list must fail signature verification');
  });

  test('Rate limiter stays active without KV, on KV errors, and blocks parallel Promise.all bursts', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ id: 'ok' }), { status: 200 });

    // 1. No KV bound at all + 8 concurrent requests -> exactly 5 succeed, 3 get 429
    const burstNoKv = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        feedbackPost({
          request: new Request('https://chronexplorer.dev/api/feedback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.5' },
            body: JSON.stringify({ topic: 'other', message: `burst ${idx}` }),
          }),
          env: { RESEND_API_KEY: 're_test' }, // CHRONEX_STATS intentionally undefined
        })
      )
    );
    const okCount = burstNoKv.filter(r => r.status === 200).length;
    const limitedCount = burstNoKv.filter(r => r.status === 429).length;
    assert.equal(okCount, 5, 'Exactly 5 requests must succeed in window');
    assert.equal(limitedCount, 3, 'Excess parallel burst requests must get 429 even without KV');

    // 2. Broken KV that throws on get/put -> in-memory limiter STILL blocks 6th request
    const brokenKv = {
      async get() { throw new Error('KV unavailable'); },
      async put() { throw new Error('KV unavailable'); },
    };
    const statuses = [];
    for (let i = 0; i < 6; i++) {
      const resp = await feedbackPost({
        request: new Request('https://chronexplorer.dev/api/feedback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' },
          body: JSON.stringify({ topic: 'other', message: `broken kv ${i}` }),
        }),
        env: { RESEND_API_KEY: 're_test', CHRONEX_STATS: brokenKv },
      });
      statuses.push(resp.status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
  });
});
