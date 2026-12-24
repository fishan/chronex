// src/services/LicenseService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';
import * as crypto from 'crypto';

export interface LicensePayload {
    jti?: string;
    licensee: string;
    email?: string;
    plan: 'personal' | 'commercial' | 'team';
    seats: number;
    issuedAt: string;
    expiresAt?: string;
}

export type LicenseStatus = 'personal' | 'valid' | 'expired' | 'revoked' | 'invalid';

export interface SignedRevocationList {
    version: number;
    updatedAt: string;
    revoked: string[];
    signature: string;
}

export interface LicenseValidationResult {
    status: LicenseStatus;
    payload?: LicensePayload;
    error?: string;
}

const LICENSE_STORAGE_KEY = 'chronex.licenseKey';
const REVOKED_JTIS_STORAGE_KEY = 'chronex.revokedJtis';
const REVOKED_UPDATED_AT_KEY = 'chronex.revokedUpdatedAt';
const LICENSE_PREFIX = 'CHX1';
const FREE_LICENSE_ENDPOINT = 'https://chronexplorer.dev/api/license-free';
const REVOCATIONS_ENDPOINT = 'https://chronexplorer.dev/api/revocations';
// Optional static offline revocation list (JTI hex IDs) bundled with releases — zero network calls.
const BUILTIN_REVOKED_JTIS: ReadonlySet<string> = new Set<string>([]);

// Ed25519 public key used for 100% offline license verification (zero telemetry, no network calls).
const CHRONEX_PUBLIC_KEY_PEM = [
    '-----BEGIN PUBLIC KEY-----',
    'MCowBQYDK2VwAyEAZVqMTlGg6yPrPfQk2cIe7aOU8BB3R/yIT4kPY6nJRMs=',
    '-----END PUBLIC KEY-----'
].join('\n');

export class LicenseService {
    private readonly statusBarItem: vscode.StatusBarItem;

    constructor(private readonly context: vscode.ExtensionContext) {
        this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
        this.statusBarItem.command = 'chronex.license.manage';
        this.context.subscriptions.push(this.statusBarItem);
        this.updateStatusBar();
    }

    public static verifyRevocationList(
        raw: unknown,
        publicKeyPem: string = CHRONEX_PUBLIC_KEY_PEM
    ): string[] | null {
        if (!raw || typeof raw !== 'object') {
            return null;
        }
        const candidate = raw as Partial<SignedRevocationList>;
        if (
            candidate.version !== 1
            || typeof candidate.updatedAt !== 'string'
            || !Array.isArray(candidate.revoked)
            || typeof candidate.signature !== 'string'
        ) {
            return null;
        }
        const cleaned = candidate.revoked.filter(
            (v): v is string => typeof v === 'string' && /^[a-f0-9]{16}$/i.test(v)
        );
        if (cleaned.length !== candidate.revoked.length) {
            return null;
        }
        try {
            const canonical = JSON.stringify({
                version: candidate.version,
                updatedAt: candidate.updatedAt,
                revoked: candidate.revoked
            });
            const verified = crypto.verify(
                null,
                Buffer.from(canonical, 'utf8'),
                publicKeyPem,
                Buffer.from(candidate.signature, 'base64url')
            );
            if (!verified) {
                return null;
            }
            return cleaned.map(v => v.toLowerCase());
        } catch {
            return null;
        }
    }

    public static verifyLicenseKey(
        rawKey: string,
        revokedJtis?: ReadonlySet<string>,
        publicKeyPem: string = CHRONEX_PUBLIC_KEY_PEM
    ): LicenseValidationResult {
        const trimmed = (rawKey || '').trim().replace(/\s+/g, '');
        if (!trimmed) {
            return { status: 'personal' };
        }

        const parts = trimmed.split('.');
        if (parts.length !== 3 || parts[0] !== LICENSE_PREFIX) {
            return { status: 'invalid', error: 'Invalid license key format.' };
        }

        const [, payloadB64, sigB64] = parts;
        if (!payloadB64 || !sigB64) {
            return { status: 'invalid', error: 'Incomplete license key.' };
        }

        try {
            const payloadBytes = Buffer.from(payloadB64, 'utf8');
            const signatureBytes = Buffer.from(sigB64, 'base64url');
            const verified = crypto.verify(null, payloadBytes, publicKeyPem, signatureBytes);
            if (!verified) {
                return { status: 'invalid', error: 'Invalid license signature.' };
            }

            const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as LicensePayload;
            if (!decoded || typeof decoded.licensee !== 'string' || !decoded.licensee.trim()) {
                return { status: 'invalid', error: 'Malformed license payload.' };
            }

            if (revokedJtis && revokedJtis.size > 0) {
                const keyFingerprint = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 16);
                const jtiLower = typeof decoded.jti === 'string' ? decoded.jti.toLowerCase() : '';
                if ((jtiLower && revokedJtis.has(jtiLower)) || revokedJtis.has(keyFingerprint)) {
                    return { status: 'revoked', payload: decoded, error: 'License has been revoked (refunded).' };
                }
            }

            if (decoded.expiresAt) {
                const expMs = Date.parse(decoded.expiresAt);
                if (!Number.isNaN(expMs) && Date.now() > expMs) {
                    return { status: 'expired', payload: decoded };
                }
            }

            return { status: 'valid', payload: decoded };
        } catch {
            return { status: 'invalid', error: 'Failed to decode license key.' };
        }
    }

    private getCachedRevokedSet(): Set<string> {
        const list = this.context.globalState.get<string[]>(REVOKED_JTIS_STORAGE_KEY, []);
        const combined = new Set<string>(BUILTIN_REVOKED_JTIS);
        if (Array.isArray(list)) {
            for (const jti of list) {
                combined.add(jti);
            }
        }
        return combined;
    }

    /**
     * Explicitly triggered by the user via "Check License Status Online" button.
     * Fetches the anonymous Ed25519-signed revocation list (sends no key, email, or user ID).
     * Never called automatically in the background.
     */
    public async checkLicenseStatusOnline(): Promise<void> {
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t('Checking Chronex license status...'),
                cancellable: false
            },
            async () => {
                try {
                    const resp = await fetch(REVOCATIONS_ENDPOINT, { method: 'GET' });
                    if (!resp.ok) {
                        throw new Error(`HTTP ${resp.status}`);
                    }
                    const data = await resp.json();
                    const verifiedList = LicenseService.verifyRevocationList(data);
                    if (!verifiedList) {
                        throw new Error('Invalid revocation list signature');
                    }
                    await this.context.globalState.update(REVOKED_JTIS_STORAGE_KEY, verifiedList);
                    await this.context.globalState.update(REVOKED_UPDATED_AT_KEY, Date.now());
                    this.updateStatusBar();

                    const current = this.getCurrentLicense();
                    if (current.status === 'revoked') {
                        await this.clearLicenseKey();
                        vscode.window.showErrorMessage(
                            `${vscode.l10n.t('This license has been revoked following a refund.')} ${vscode.l10n.t('License key removed. Switched to Personal (Free) mode.')}`
                        );
                    } else if (current.status === 'expired') {
                        vscode.window.showWarningMessage(
                            vscode.l10n.t('This license has expired ({0}).', current.payload?.expiresAt?.slice(0, 10) || '')
                        );
                    } else if (current.status === 'valid') {
                        vscode.window.showInformationMessage(
                            vscode.l10n.t('Your license is valid and up to date.')
                        );
                    } else {
                        vscode.window.showInformationMessage(
                            vscode.l10n.t('Revocation list updated. Personal (Free) mode is active.')
                        );
                    }
                } catch {
                    vscode.window.showWarningMessage(
                        vscode.l10n.t('Could not reach chronexplorer.dev. Offline license verification continues working normally.')
                    );
                }
            }
        );
    }

    public getCurrentLicense(): LicenseValidationResult {
        const saved = this.context.globalState.get<string>(LICENSE_STORAGE_KEY);
        if (!saved) {
            return { status: 'personal' };
        }
        return LicenseService.verifyLicenseKey(saved, this.getCachedRevokedSet());
    }

    public async setLicenseKey(rawKey: string): Promise<LicenseValidationResult> {
        const normalized = rawKey.trim().replace(/\s+/g, '');
        const result = LicenseService.verifyLicenseKey(normalized, this.getCachedRevokedSet());
        if (result.status === 'valid' || result.status === 'expired') {
            await this.context.globalState.update(LICENSE_STORAGE_KEY, normalized);
            this.updateStatusBar();
        }
        return result;
    }

    public async clearLicenseKey(): Promise<void> {
        await this.context.globalState.update(LICENSE_STORAGE_KEY, undefined);
        this.updateStatusBar();
    }

    public updateStatusBar(): void {
        const lic = this.getCurrentLicense();
        if (lic.status === 'valid' && lic.payload) {
            const planLabel = lic.payload.plan === 'team'
                ? 'Team'
                : lic.payload.plan === 'commercial'
                    ? 'Pro'
                    : 'Personal';
            const titleLabel = lic.payload.plan === 'personal'
                ? vscode.l10n.t('Chronex Free Personal License')
                : vscode.l10n.t('Chronex Commercial License');
            this.statusBarItem.text = `$(verified) Chronex ${planLabel}`;
            const baseTooltip = vscode.l10n.t(
                '{0}\nLicensed to: {1}\nSeats: {2}',
                titleLabel,
                lic.payload.licensee,
                String(lic.payload.seats || 1)
            );
            this.statusBarItem.tooltip = lic.payload.expiresAt
                ? `${baseTooltip}\n${vscode.l10n.t('Valid until: {0}', lic.payload.expiresAt.slice(0, 10))}`
                : baseTooltip;
            this.statusBarItem.show();
        } else if (lic.status === 'revoked' && lic.payload) {
            this.statusBarItem.text = `$(error) Chronex (${vscode.l10n.t('License Revoked')})`;
            this.statusBarItem.tooltip = vscode.l10n.t(
                'Commercial license for {0} was revoked following a refund. Click to manage.',
                lic.payload.licensee
            );
            this.statusBarItem.show();
        } else if (lic.status === 'expired' && lic.payload) {
            this.statusBarItem.text = `$(warning) Chronex (${vscode.l10n.t('License Expired')})`;
            this.statusBarItem.tooltip = vscode.l10n.t(
                'Commercial license for {0} has expired. Click to manage.',
                lic.payload.licensee
            );
            this.statusBarItem.show();
        } else {
            // Keep status bar clean in Personal (Free) mode; accessible via Command Palette anytime.
            this.statusBarItem.hide();
        }
    }

    public async showManageDialog(): Promise<void> {
        const current = this.getCurrentLicense();

        let statusDetail: string;
        if (current.status === 'valid' && current.payload) {
            const p = current.payload;
            const exp = p.expiresAt ? p.expiresAt.slice(0, 10) : vscode.l10n.t('perpetual');
            const planText = p.plan === 'team'
                ? vscode.l10n.t('Team')
                : p.plan === 'commercial'
                    ? vscode.l10n.t('Commercial')
                    : vscode.l10n.t('Personal (Free)');
            statusDetail = vscode.l10n.t(
                'Active ({0}): {1} · Seats: {2} · Until: {3}',
                planText,
                p.licensee,
                String(p.seats || 1),
                exp
            );
        } else if (current.status === 'revoked' && current.payload) {
            statusDetail = vscode.l10n.t('Revoked ({0} · refunded)', current.payload.licensee);
        } else if (current.status === 'expired' && current.payload) {
            const exp = current.payload.expiresAt ? current.payload.expiresAt.slice(0, 10) : '';
            statusDetail = vscode.l10n.t('Expired ({0}, ended {1})', current.payload.licensee, exp);
        } else {
            statusDetail = vscode.l10n.t('Personal (Free · unregistered · for non-commercial & educational use)');
        }

        const items: Array<vscode.QuickPickItem & { action: 'free' | 'enter' | 'check' | 'remove' | 'buy' }> = [];

        if (current.status === 'personal') {
            items.push({
                label: `$(sparkle) ${vscode.l10n.t('Get Free Personal License (1-Click)')}`,
                description: vscode.l10n.t('Instant key for personal, OSS & educational use'),
                action: 'free'
            });
        }

        items.push(
            {
                label: `$(key) ${vscode.l10n.t('Enter Commercial License Key')}`,
                description: vscode.l10n.t('100% offline Ed25519 verification'),
                action: 'enter'
            }
        );

        if (current.payload && current.payload.plan !== 'personal') {
            items.push({
                label: `$(sync) ${vscode.l10n.t('Check License Status Online')}`,
                description: vscode.l10n.t('Fetch signed revocation list (no key or email sent)'),
                action: 'check'
            });
        }

        items.push(
            {
                label: `$(globe) ${vscode.l10n.t('Get a Commercial License (€5/mo or €49/yr)')}`,
                description: 'https://chronexplorer.dev/#pricing',
                action: 'buy'
            }
        );

        if (current.status === 'valid' || current.status === 'expired' || current.status === 'revoked' || current.status === 'invalid') {
            items.push({
                label: `$(trash) ${vscode.l10n.t('Remove Saved License Key')}`,
                description: vscode.l10n.t('Switch back to Personal (Free) mode'),
                action: 'remove'
            });
        }

        const picked = await vscode.window.showQuickPick(items, {
            title: vscode.l10n.t('Chronex License'),
            placeHolder: statusDetail
        });

        if (!picked) { return; }

        if (picked.action === 'free') {
            await this.requestOneClickPersonalLicense();
            return;
        }

        if (picked.action === 'check') {
            await this.checkLicenseStatusOnline();
            return;
        }

        if (picked.action === 'buy') {
            vscode.env.openExternal(vscode.Uri.parse('https://chronexplorer.dev/#pricing'));
            return;
        }

        if (picked.action === 'remove') {
            await this.clearLicenseKey();
            vscode.window.showInformationMessage(
                vscode.l10n.t('License key removed. Switched to Personal (Free) mode.')
            );
            return;
        }

        if (picked.action === 'enter') {
            const rawKey = await vscode.window.showInputBox({
                title: vscode.l10n.t('Activate Chronex License'),
                prompt: vscode.l10n.t('Paste your CHX1.... license key'),
                placeHolder: 'CHX1.eyJsaWNlbnNlZSI6...',
                ignoreFocusOut: true
            });
            if (!rawKey) { return; }

            const res = await this.setLicenseKey(rawKey);
            if (res.status === 'valid' && res.payload) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t(
                        'License activated for {0} ({1} seat(s)). Thank you for supporting Chronex!',
                        res.payload.licensee,
                        String(res.payload.seats || 1)
                    )
                );
            } else if (res.status === 'revoked' && res.payload) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('License for {0} was revoked following a refund.', res.payload.licensee)
                );
            } else if (res.status === 'expired' && res.payload) {
                vscode.window.showWarningMessage(
                    vscode.l10n.t(
                        'Key for {0} was recognized, but has expired ({1}).',
                        res.payload.licensee,
                        res.payload.expiresAt?.slice(0, 10) || ''
                    )
                );
            } else {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Invalid license key. Please verify that the entire key was copied correctly.')
                );
            }
        }
    }

    private async requestOneClickPersonalLicense(): Promise<void> {
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t('Issuing free Chronex Personal license...'),
                cancellable: false
            },
            async () => {
                try {
                    const resp = await fetch(FREE_LICENSE_ENDPOINT, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            language: vscode.env.language || 'en',
                            source: 'vscode-extension'
                        })
                    });
                    if (!resp.ok) {
                        throw new Error(`HTTP ${resp.status}`);
                    }
                    const data = await resp.json() as { ok?: boolean; licenseKey?: string };
                    if (!data?.ok || !data.licenseKey) {
                        throw new Error('Missing license key in response');
                    }
                    const res = await this.setLicenseKey(data.licenseKey);
                    if (res.status === 'valid') {
                        vscode.window.showInformationMessage(
                            vscode.l10n.t('Chronex Free Personal License activated! Thank you for using Chronex.')
                        );
                    } else {
                        throw new Error('Signature verification failed');
                    }
                } catch {
                    vscode.window.showWarningMessage(
                        vscode.l10n.t('Could not reach chronexplorer.dev to issue a key. Chronex continues working normally in free personal mode.')
                    );
                }
            }
        );
    }
}
