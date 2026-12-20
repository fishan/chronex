// Shared billing & Ed25519 license signing helpers for Cloudflare Pages Functions.
// Note: Directory prefix "_" ensures Cloudflare Pages does not expose this as a public route.

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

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

export async function signLicenseKey(privatePem, payload) {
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
  return `CHX1.${payloadB64}.${sigB64}`;
}

const CIS_PPP_COUNTRIES = new Set(['RU', 'BY', 'KZ', 'UA', 'UZ', 'AM', 'KG', 'MD', 'GE', 'AZ', 'TJ', 'TM']);
const EU_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR',
  'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK',
  'SI', 'ES', 'SE', 'NO', 'IS', 'LI', 'CH', 'GB',
]);

/**
 * Resolve pricing tier strictly from Cloudflare IP geolocation country (request.cf.country).
 * Prevents bypassing regional PPP discounts by simply switching UI language.
 */
export function resolveGeoTier(country) {
  const cc = (country || '').toString().trim().toUpperCase();
  if (cc === 'IN') return 'in';
  if (cc === 'CN') return 'cn';
  if (CIS_PPP_COUNTRIES.has(cc)) return 'cis';
  if (cc === 'JP') return 'jp';
  if (cc === 'BR') return 'br';
  if (EU_COUNTRIES.has(cc)) return 'eu';
  return 'us';
}

/**
 * Resolve Stripe currency & unit_amount (in smallest currency unit) with IP-based PPP regional discounts:
 * - EU (EUR): €5/mo or €49/yr (Team €4/seat/mo or €39/seat/yr)
 * - US / RoW (USD): $5.50/mo or $54/yr (Team $4.40/seat/mo or $43/seat/yr)
 * - CIS (-50%, billed in EUR): €2.50/mo or €24.50/yr (Team €2/seat/mo or €19.50/seat/yr)
 * - CN (-50%, CNY with Alipay/WeChat Pay): ¥19/mo or ¥190/yr (Team ¥16/seat/mo or ¥154/seat/yr)
 * - IN (-60%, INR with UPI): ₹180/mo or ₹1,750/yr (Team ₹140/seat/mo or ₹1,390/seat/yr)
 * - JP (JPY, zero-decimal): ¥820/mo or ¥8,080/yr (Team ¥660/seat/mo or ¥6,430/seat/yr)
 * - BR (BRL with Pix): R$30/mo or R$294/yr (Team R$24/seat/mo or R$234/seat/yr)
 */
export function resolvePricing(plan, billing, lang, country) {
  const cleanPlan = plan === 'team' ? 'team' : 'commercial';
  const cleanBilling = billing === 'monthly' ? 'monthly' : 'yearly';
  const cleanLang = (lang || 'en').toLowerCase().split('-')[0];
  const tier = resolveGeoTier(country);

  const table = {
    us:  { currency: 'usd', commercial: { monthly: 550, yearly: 5400 },   team: { monthly: 440, yearly: 4300 } },
    eu:  { currency: 'eur', commercial: { monthly: 500, yearly: 4900 },   team: { monthly: 400, yearly: 3900 } },
    cis: { currency: 'eur', commercial: { monthly: 250, yearly: 2450 },   team: { monthly: 200, yearly: 1950 } },
    cn:  { currency: 'cny', commercial: { monthly: 1900, yearly: 19000 }, team: { monthly: 1600, yearly: 15400 } },
    in:  { currency: 'inr', commercial: { monthly: 18000, yearly: 175000 }, team: { monthly: 14000, yearly: 139000 } },
    jp:  { currency: 'jpy', commercial: { monthly: 820, yearly: 8080 },   team: { monthly: 660, yearly: 6430 } },
    br:  { currency: 'brl', commercial: { monthly: 3000, yearly: 29400 }, team: { monthly: 2400, yearly: 23400 } },
  };

  const entry = table[tier] || table.us;
  return {
    plan: cleanPlan,
    billing: cleanBilling,
    interval: cleanBilling === 'monthly' ? 'month' : 'year',
    currency: entry.currency,
    unitAmount: entry[cleanPlan][cleanBilling],
    lang: cleanLang,
    tier,
    country: (country || '').toString().trim().toUpperCase() || 'UNKNOWN',
  };
}

export function computeExpiryIso(billing, baseMs = Date.now()) {
  // Small grace buffer (+5 days) so auto-renewal invoices never interrupt active users
  const days = billing === 'monthly' ? 35 : 370;
  return new Date(baseMs + days * 24 * 60 * 60 * 1000).toISOString();
}

export async function issueLicenseFromMetadata(privatePem, meta) {
  const plan = meta.plan === 'team' ? 'team' : 'commercial';
  const billing = meta.billing === 'monthly' ? 'monthly' : 'yearly';
  const seats = Math.max(1, Math.min(500, parseInt(meta.seats || '1', 10) || 1));
  const email = (meta.email || '').trim();
  const licensee = (meta.licensee || email || 'Chronex Customer').trim();
  const issuedAt = new Date().toISOString();
  const expiresAt = computeExpiryIso(billing);

  const payload = {
    licensee,
    ...(email ? { email } : {}),
    plan,
    seats,
    issuedAt,
    expiresAt,
  };

  const licenseKey = await signLicenseKey(privatePem, payload);
  return { licenseKey, payload };
}

export async function verifyStripeWebhookSignature(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = {};
  for (const kv of sigHeader.split(',')) {
    const [k, v] = kv.split('=');
    if (k && v) {
      if (!parts[k]) parts[k] = [];
      parts[k].push(v);
    }
  }
  const timestamp = parts.t && parts.t[0];
  const signatures = parts.v1 || [];
  if (!timestamp || signatures.length === 0) return false;

  // Reject replay attacks older than 5 minutes
  const tsSec = parseInt(timestamp, 10);
  if (Number.isNaN(tsSec) || Math.abs(Math.floor(Date.now() / 1000) - tsSec) > 300) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signedPayload = `${timestamp}.${rawBody}`;
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signedPayload)));
  const expectedHex = Array.from(mac).map(b => b.toString(16).padStart(2, '0')).join('');

  // Constant-time comparison against any v1 signature
  for (const sig of signatures) {
    if (sig.length !== expectedHex.length) continue;
    let diff = 0;
    for (let i = 0; i < expectedHex.length; i++) {
      diff |= sig.charCodeAt(i) ^ expectedHex.charCodeAt(i);
    }
    if (diff === 0) return true;
  }
  return false;
}

export async function sendLicenseEmail(env, { to, licensee, plan, seats, expiresAt, licenseKey }) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey || !to) return false;

  const fromEmail = env.LICENSE_FROM_EMAIL || env.FEEDBACK_FROM_EMAIL || 'Chronex <noreply@mail.chronexplorer.dev>';
  const planTitle = plan === 'team' ? `Chronex Team (${seats} seats)` : 'Chronex Commercial (1 seat)';
  const expDate = expiresAt ? expiresAt.slice(0, 10) : 'Never';

  const text = [
    `Hello ${licensee},`,
    '',
    `Thank you for purchasing ${planTitle}!`,
    `Your offline Ed25519 license key is below (valid until ${expDate}):`,
    '',
    licenseKey,
    '',
    'How to activate in VS Code:',
    '1. Open Command Palette (Ctrl+Shift+P / Cmd+Shift+P)',
    '2. Run: Chronex: Manage License',
    '3. Select "Enter License Key" and paste the key above.',
    '',
    'Verification is 100% offline with zero telemetry.',
    'Questions? Reply to chronexplorer@gmail.com',
    '',
    '— Chronex (https://chronexplorer.dev)',
  ].join('\n');

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [to],
      reply_to: 'chronexplorer@gmail.com',
      subject: `Your ${planTitle} License Key`,
      text,
    }),
  });
  return resp.ok;
}
