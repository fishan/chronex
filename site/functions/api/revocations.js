/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

// Cloudflare Pages Function: GET /api/revocations
// Publishes an anonymous, Ed25519-signed list of revoked (refunded/disputed) license JTIs.
// Clients send NO license key, NO email, and NO user identifier (zero telemetry).

import {
  CORS_HEADERS,
  getRevokedJtisFromKv,
  signRevocationList,
} from '../_lib/chronex-billing.js';

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context) {
  const { env } = context;
  const privatePem = env.LICENSE_PRIVATE_KEY_PEM;
  if (!privatePem) {
    return new Response(JSON.stringify({ ok: false, error: 'Revocation list signing is not configured' }), {
      status: 503,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  try {
    const revoked = await getRevokedJtisFromKv(env.CHRONEX_STATS);
    const signed = await signRevocationList(privatePem, revoked);
    return new Response(JSON.stringify(signed), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=900',
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: err && err.message ? err.message : 'Failed to build revocation list' }),
      {
        status: 500,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      }
    );
  }
}
