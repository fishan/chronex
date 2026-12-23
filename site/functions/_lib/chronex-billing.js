/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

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

const EMAIL_I18N = {
  en: {
    subject: (p) => `Your ${p} License Key`,
    teamPlan: (s) => `Chronex Team (${s} seats)`,
    commPlan: 'Chronex Commercial (1 seat)',
    hello: (n) => `Hello ${n},`,
    thanks: (p) => `Thank you for purchasing ${p}!`,
    keyIntro: (d) => `Your offline Ed25519 license key is below (valid until ${d}):`,
    never: 'Never',
    howTitle: 'How to activate in VS Code:',
    step1: '1. Open Command Palette (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. Run: Chronex: Manage License',
    step3: '3. Select "Enter License Key" and paste the key above.',
    offline: 'Verification is 100% offline with zero telemetry.',
    support: 'Questions? Reply to chronexplorer@gmail.com',
  },
  ru: {
    subject: (p) => `Ваш лицензионный ключ ${p}`,
    teamPlan: (s) => `Chronex Team (${s} мест)`,
    commPlan: 'Chronex Commercial (1 место)',
    hello: (n) => `Здравствуйте, ${n}!`,
    thanks: (p) => `Спасибо за покупку ${p}!`,
    keyIntro: (d) => `Ваш офлайн-ключ лицензии Ed25519 (действителен до ${d}):`,
    never: 'Бессрочно',
    howTitle: 'Как активировать в VS Code:',
    step1: '1. Откройте палитру команд (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. Выполните: Chronex: Manage License',
    step3: '3. Выберите «Enter License Key» и вставьте ключ выше.',
    offline: 'Проверка ключа работает на 100% офлайн, без телеметрии.',
    support: 'Вопросы? Напишите на chronexplorer@gmail.com',
  },
  zh: {
    subject: (p) => `您的 ${p} 许可证密钥`,
    teamPlan: (s) => `Chronex Team（${s} 席位）`,
    commPlan: 'Chronex Commercial（1 席位）',
    hello: (n) => `您好，${n}：`,
    thanks: (p) => `感谢购买 ${p}！`,
    keyIntro: (d) => `以下是您的离线 Ed25519 许可证密钥（有效期至 ${d}）：`,
    never: '永久',
    howTitle: '如何在 VS Code 中激活：',
    step1: '1. 打开命令面板（Ctrl+Shift+P / Cmd+Shift+P）',
    step2: '2. 运行：Chronex: Manage License',
    step3: '3. 选择 "Enter License Key" 并粘贴上方密钥。',
    offline: '验证 100% 离线完成，零遥测。',
    support: '如有疑问，请回复至 chronexplorer@gmail.com',
  },
  ja: {
    subject: (p) => `${p} ライセンスキーのご案内`,
    teamPlan: (s) => `Chronex Team（${s} シート）`,
    commPlan: 'Chronex Commercial（1 シート）',
    hello: (n) => `${n} 様`,
    thanks: (p) => `${p} をご購入いただきありがとうございます。`,
    keyIntro: (d) => `オフライン Ed25519 ライセンスキーをお送りします（有効期限: ${d}）：`,
    never: '無期限',
    howTitle: 'VS Code での有効化手順：',
    step1: '1. コマンドパレットを開きます（Ctrl+Shift+P / Cmd+Shift+P）',
    step2: '2. Chronex: Manage License を実行します',
    step3: '3. "Enter License Key" を選択し、上記のキーを貼り付けます。',
    offline: '検証は 100% オフラインで行われ、テレメトリは一切送信されません。',
    support: 'ご不明な点は chronexplorer@gmail.com までお問い合わせください。',
  },
  hi: {
    subject: (p) => `आपकी ${p} लाइसेंस कुंजी`,
    teamPlan: (s) => `Chronex Team (${s} सीटें)`,
    commPlan: 'Chronex Commercial (1 सीट)',
    hello: (n) => `नमस्ते ${n},`,
    thanks: (p) => `${p} खरीदने के लिए धन्यवाद!`,
    keyIntro: (d) => `आपकी ऑफ़लाइन Ed25519 लाइसेंस कुंजी नीचे दी गई है (वैधता: ${d}):`,
    never: 'असीमित',
    howTitle: 'VS Code में सक्रिय कैसे करें:',
    step1: '1. Command Palette खोलें (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. चलाएं: Chronex: Manage License',
    step3: '3. "Enter License Key" चुनें और ऊपर दी गई कुंजी पेस्ट करें।',
    offline: 'सत्यापन 100% ऑफ़लाइन है और कोई टेलीमेट्री नहीं भेजी जाती।',
    support: 'कोई प्रश्न? chronexplorer@gmail.com पर लिखें',
  },
  fr: {
    subject: (p) => `Votre clé de licence ${p}`,
    teamPlan: (s) => `Chronex Team (${s} postes)`,
    commPlan: 'Chronex Commercial (1 poste)',
    hello: (n) => `Bonjour ${n},`,
    thanks: (p) => `Merci pour votre achat de ${p} !`,
    keyIntro: (d) => `Voici votre clé de licence hors ligne Ed25519 (valide jusqu’au ${d}) :`,
    never: 'Illimité',
    howTitle: 'Comment activer dans VS Code :',
    step1: '1. Ouvrez la palette de commandes (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. Exécutez : Chronex: Manage License',
    step3: '3. Choisissez « Enter License Key » et collez la clé ci-dessus.',
    offline: 'La vérification est 100 % hors ligne, sans aucune télémétrie.',
    support: 'Des questions ? Écrivez à chronexplorer@gmail.com',
  },
  de: {
    subject: (p) => `Ihr ${p}-Lizenzschlüssel`,
    teamPlan: (s) => `Chronex Team (${s} Plätze)`,
    commPlan: 'Chronex Commercial (1 Platz)',
    hello: (n) => `Hallo ${n},`,
    thanks: (p) => `Vielen Dank für den Kauf von ${p}!`,
    keyIntro: (d) => `Unten finden Sie Ihren Offline-Ed25519-Lizenzschlüssel (gültig bis ${d}):`,
    never: 'Unbegrenzt',
    howTitle: 'Aktivierung in VS Code:',
    step1: '1. Befehlspalette öffnen (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. Ausführen: Chronex: Manage License',
    step3: '3. „Enter License Key“ wählen und den Schlüssel oben einfügen.',
    offline: 'Die Prüfung erfolgt 100 % offline ohne Telemetrie.',
    support: 'Fragen? Antworten Sie an chronexplorer@gmail.com',
  },
  es: {
    subject: (p) => `Tu clave de licencia ${p}`,
    teamPlan: (s) => `Chronex Team (${s} asientos)`,
    commPlan: 'Chronex Commercial (1 asiento)',
    hello: (n) => `Hola ${n},`,
    thanks: (p) => `¡Gracias por comprar ${p}!`,
    keyIntro: (d) => `Tu clave de licencia offline Ed25519 está abajo (válida hasta ${d}):`,
    never: 'Sin vencimiento',
    howTitle: 'Cómo activar en VS Code:',
    step1: '1. Abre la paleta de comandos (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. Ejecuta: Chronex: Manage License',
    step3: '3. Selecciona «Enter License Key» y pega la clave de arriba.',
    offline: 'La verificación es 100 % offline y sin telemetría.',
    support: '¿Preguntas? Responde a chronexplorer@gmail.com',
  },
  pt: {
    subject: (p) => `Sua chave de licença ${p}`,
    teamPlan: (s) => `Chronex Team (${s} assentos)`,
    commPlan: 'Chronex Commercial (1 assento)',
    hello: (n) => `Olá ${n},`,
    thanks: (p) => `Obrigado por adquirir ${p}!`,
    keyIntro: (d) => `Sua chave de licença offline Ed25519 está abaixo (válida até ${d}):`,
    never: 'Sem expiração',
    howTitle: 'Como ativar no VS Code:',
    step1: '1. Abra a paleta de comandos (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. Execute: Chronex: Manage License',
    step3: '3. Selecione "Enter License Key" e cole a chave acima.',
    offline: 'A verificação é 100% offline e sem telemetria.',
    support: 'Dúvidas? Responda para chronexplorer@gmail.com',
  },
  it: {
    subject: (p) => `La tua chiave di licenza ${p}`,
    teamPlan: (s) => `Chronex Team (${s} posti)`,
    commPlan: 'Chronex Commercial (1 posto)',
    hello: (n) => `Ciao ${n},`,
    thanks: (p) => `Grazie per aver acquistato ${p}!`,
    keyIntro: (d) => `Ecco la tua chiave di licenza offline Ed25519 (valida fino al ${d}):`,
    never: 'Senza scadenza',
    howTitle: 'Come attivare in VS Code:',
    step1: '1. Apri la Command Palette (Ctrl+Shift+P / Cmd+Shift+P)',
    step2: '2. Esegui: Chronex: Manage License',
    step3: '3. Seleziona "Enter License Key" e incolla la chiave sopra.',
    offline: 'La verifica è 100% offline con zero telemetria.',
    support: 'Domande? Scrivi a chronexplorer@gmail.com',
  },
};

export async function sendLicenseEmail(env, { to, licensee, plan, seats, expiresAt, licenseKey, lang }) {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey || !to) return false;

  const cleanLang = (lang || 'en').toString().toLowerCase().split('-')[0];
  const T = EMAIL_I18N[cleanLang] || EMAIL_I18N.en;

  const fromEmail = env.LICENSE_FROM_EMAIL || env.FEEDBACK_FROM_EMAIL || 'Chronex <noreply@mail.chronexplorer.dev>';
  const planTitle = plan === 'team' ? T.teamPlan(seats) : T.commPlan;
  const expDate = expiresAt ? expiresAt.slice(0, 10) : T.never;

  const text = [
    T.hello(licensee),
    '',
    T.thanks(planTitle),
    T.keyIntro(expDate),
    '',
    licenseKey,
    '',
    T.howTitle,
    T.step1,
    T.step2,
    T.step3,
    '',
    T.offline,
    T.support,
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
      subject: T.subject(planTitle),
      text,
    }),
  });
  return resp.ok;
}
