#!/usr/bin/env node
// scripts/generate-license.js
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */
/**
 * Local Ed25519 license key generator for Chronex.
 * Requires scripts/license-private.pem (gitignored — NEVER commit your private key!).
 *
 * Usage:
 *   node scripts/generate-license.js --name "Acme Corp" --email "dev@acme.com" --plan commercial --seats 1 --days 365
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
function getArg(flag, fallback) {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const licensee = getArg('--name', '');
const email = getArg('--email', '');
const plan = getArg('--plan', 'commercial') === 'team' ? 'team' : 'commercial';
const seats = Math.max(1, parseInt(getArg('--seats', '1'), 10) || 1);
const days = parseInt(getArg('--days', '365'), 10);

if (!licensee) {
    console.error('Usage: node scripts/generate-license.js --name "Company or Person" [--email "a@b.com"] [--plan commercial|team] [--seats 1] [--days 365]');
    process.exit(1);
}

const privateKeyPath = path.join(__dirname, 'license-private.pem');
if (!fs.existsSync(privateKeyPath)) {
    console.error(`Private key not found at ${privateKeyPath}`);
    process.exit(1);
}

const privateKeyPem = fs.readFileSync(privateKeyPath, 'utf8');
const now = new Date();
const payload = {
    licensee,
    ...(email ? { email } : {}),
    plan,
    seats,
    issuedAt: now.toISOString(),
    ...(Number.isFinite(days) && days > 0 ? { expiresAt: new Date(now.getTime() + days * 86400 * 1000).toISOString() } : {})
};

const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
const signature = crypto.sign(null, Buffer.from(payloadB64, 'utf8'), privateKeyPem).toString('base64url');
const licenseKey = `CHX1.${payloadB64}.${signature}`;

console.log('\nGenerated Chronex License Payload:');
console.log(JSON.stringify(payload, null, 2));
console.log('\nLicense Key:\n');
console.log(licenseKey);
console.log('');
