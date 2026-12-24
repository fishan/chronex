/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

// Cloudflare Pages Function: POST /api/feedback
// Receives feedback from chronexplorer.dev and from the Chronex VS Code extension,
// then forwards it to chronexplorer@gmail.com via Resend (free tier: 3,000 emails/mo).
//
// Required environment variable in Cloudflare Pages -> Settings -> Environment variables:
//   RESEND_API_KEY   (get free key at https://resend.com)
// Optional environment variables:
//   FEEDBACK_TO      (default: chronexplorer@gmail.com)
//   FEEDBACK_FROM    (default: Chronex Feedback <feedback@mail.chronexplorer.dev>)

import { checkRateLimit } from '../_lib/chronex-billing.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const TOPIC_LABELS = {
  feature: 'Feature Request / Suggestion',
  bug: 'Bug Report',
  license: 'Commercial / Team License',
  other: 'General Question',
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

const FEEDBACK_RATE_LIMIT = 5; // max 5 submissions per 10-minute window per IP
const RATE_WINDOW_SECONDS = 600;

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const allowed = await checkRateLimit(env.CHRONEX_STATS, request, 'fb', FEEDBACK_RATE_LIMIT, RATE_WINDOW_SECONDS);
    if (!allowed) {
      return new Response(JSON.stringify({ ok: false, error: 'Too many requests. Please try again later.' }), {
        status: 429,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Retry-After': String(RATE_WINDOW_SECONDS) },
      });
    }

    const body = await request.json();

    // Honeypot anti-spam check
    if (body && body.website) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const topicKey = typeof body?.topic === 'string' && TOPIC_LABELS[body.topic] ? body.topic : 'other';
    const topicLabel = TOPIC_LABELS[topicKey];
    const email = typeof body?.email === 'string' ? body.email.trim().replace(/[\r\n]/g, '').slice(0, 200) : '';
    const message = typeof body?.message === 'string' ? body.message.trim().slice(0, 8000) : '';
    const source = typeof body?.source === 'string' ? body.source.trim().replace(/[\r\n]/g, '').slice(0, 64) : 'web';
    const meta = body?.meta && typeof body.meta === 'object' ? body.meta : null;

    if (!message || message.length < 3) {
      return new Response(JSON.stringify({ ok: false, error: 'Message is required.' }), {
        status: 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const apiKey = env.RESEND_API_KEY;
    if (!apiKey) {
      return new Response(JSON.stringify({ ok: false, error: 'Mail service is not configured yet.' }), {
        status: 503,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const toAddress = env.FEEDBACK_TO || 'chronexplorer@gmail.com';
    const fromAddress = env.FEEDBACK_FROM || 'Chronex Feedback <feedback@mail.chronexplorer.dev>';

    const lines = [
      `Topic: ${topicLabel}`,
      `Source: ${source}`,
      `Reply-To: ${email || '(not provided)'}`,
    ];
    if (meta) {
      const serializedMeta = JSON.stringify(meta);
      lines.push(`Meta: ${serializedMeta.length > 2000 ? serializedMeta.slice(0, 2000) + '…(truncated)' : serializedMeta}`);
    }
    lines.push('', '--- Message ---', message);

    const payload = {
      from: fromAddress,
      to: [toAddress],
      subject: `[Chronex ${topicLabel}] from ${email || source}`,
      text: lines.join('\n'),
    };
    if (email && email.includes('@')) {
      payload.reply_to = email;
    }

    const resendResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!resendResp.ok) {
      const errText = await resendResp.text();
      return new Response(JSON.stringify({ ok: false, error: 'Upstream mail error', details: errText.slice(0, 300) }), {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid request' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }
}
