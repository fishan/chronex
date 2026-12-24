/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

// Cloudflare Pages Function: POST /api/license-free
// Issues a signed offline Ed25519 Personal (Free) license key in 1 click
// and increments anonymous registration counters in Cloudflare KV (optional).
//
// Required secret in Cloudflare Pages -> Settings -> Environment variables:
//   LICENSE_PRIVATE_KEY_PEM   (contents of your local scripts/license-private.pem)
// Optional KV namespace binding:
//   CHRONEX_STATS             (stores total count and counts by language/country)

import { checkRateLimit } from '../_lib/chronex-billing.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function pemToArrayBuffer(pem) {
  const b64 = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

const FREE_LICENSE_RATE_LIMIT = 10; // max 10 requests per 10-minute window per IP
const RATE_WINDOW_SECONDS = 600;

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const allowed = await checkRateLimit(env.CHRONEX_STATS, request, 'free', FREE_LICENSE_RATE_LIMIT, RATE_WINDOW_SECONDS);
    if (!allowed) {
      return new Response(JSON.stringify({ ok: false, error: 'Too many requests. Please try again later.' }), {
        status: 429,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Retry-After': String(RATE_WINDOW_SECONDS) },
      });
    }

    const body = await request.json().catch(() => ({}));
    const privatePem = env.LICENSE_PRIVATE_KEY_PEM;
    if (!privatePem) {
      return new Response(JSON.stringify({ ok: false, error: 'License signing key is not configured.' }), {
        status: 503,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const email = typeof body?.email === 'string' ? body.email.trim().replace(/[\r\n]/g, '').slice(0, 200) : '';
    const ALLOWED_LANGS = new Set(['en', 'ru', 'zh', 'ja', 'hi', 'fr', 'de', 'es', 'pt', 'it']);
    const rawLang = typeof body?.language === 'string' ? body.language.trim().toLowerCase().split(/[-_]/)[0] : 'en';
    const lang = ALLOWED_LANGS.has(rawLang) ? rawLang : 'other';
    const rawCountry = typeof request.cf?.country === 'string' ? request.cf.country.trim().toUpperCase() : 'XX';
    const country = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : 'XX';

    const payload = {
      licensee: email || 'Personal User',
      ...(email ? { email } : {}),
      plan: 'personal',
      seats: 1,
      issuedAt: new Date().toISOString(),
    };

    const encoder = new TextEncoder();
    const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
    const privateKey = await crypto.subtle.importKey(
      'pkcs8',
      pemToArrayBuffer(privatePem),
      { name: 'Ed25519' },
      false,
      ['sign']
    );
    const sigBuffer = await crypto.subtle.sign('Ed25519', privateKey, encoder.encode(payloadB64));
    const sigB64 = toBase64Url(new Uint8Array(sigBuffer));
    const licenseKey = `CHX1.${payloadB64}.${sigB64}`;

    // Increment anonymous counters in KV if bound
    if (env.CHRONEX_STATS) {
      const inc = async (key) => {
        const cur = parseInt((await env.CHRONEX_STATS.get(key)) || '0', 10) || 0;
        await env.CHRONEX_STATS.put(key, String(cur + 1));
      };
      context.waitUntil(
        Promise.all([
          inc('free_licenses:total'),
          inc(`free_licenses:lang:${lang}`),
          inc(`free_licenses:country:${country}`),
        ])
      );
    }

    return new Response(JSON.stringify({ ok: true, licenseKey, payload }), {
      status: 200,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: 'Failed to issue license.' }), {
      status: 500,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }
}
