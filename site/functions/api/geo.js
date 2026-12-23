/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

// Cloudflare Pages Function: GET /api/geo
// Returns the visitor's ISO country code and PPP pricing tier derived from Cloudflare's edge IP geolocation.

import { CORS_HEADERS, resolveGeoTier } from '../_lib/chronex-billing.js';

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context) {
  const { request } = context;
  const country = ((request.cf && request.cf.country) || '').toString().trim().toUpperCase();
  const tier = resolveGeoTier(country);

  return new Response(JSON.stringify({ ok: true, country: country || 'UNKNOWN', tier }), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}
