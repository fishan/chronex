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
    licensee: string;
    email?: string;
    plan: 'personal' | 'commercial' | 'team';
    seats: number;
    issuedAt: string;
    expiresAt?: string;
}

export type LicenseStatus = 'personal' | 'valid' | 'expired' | 'invalid';

export interface LicenseValidationResult {
    status: LicenseStatus;
    payload?: LicensePayload;
    error?: string;
}

const LICENSE_STORAGE_KEY = 'chronex.licenseKey';
const LICENSE_PREFIX = 'CHX1';
const FREE_LICENSE_ENDPOINT = 'https://chronexplorer.dev/api/license-free';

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

    public static verifyLicenseKey(rawKey: string): LicenseValidationResult {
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
            const verified = crypto.verify(null, payloadBytes, CHRONEX_PUBLIC_KEY_PEM, signatureBytes);
            if (!verified) {
                return { status: 'invalid', error: 'Invalid license signature.' };
            }

            const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as LicensePayload;
            if (!decoded || typeof decoded.licensee !== 'string' || !decoded.licensee.trim()) {
                return { status: 'invalid', error: 'Malformed license payload.' };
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

    public getCurrentLicense(): LicenseValidationResult {
        const saved = this.context.globalState.get<string>(LICENSE_STORAGE_KEY);
        if (!saved) {
            return { status: 'personal' };
        }
        return LicenseService.verifyLicenseKey(saved);
    }

    public async setLicenseKey(rawKey: string): Promise<LicenseValidationResult> {
        const result = LicenseService.verifyLicenseKey(rawKey);
        if (result.status === 'valid' || result.status === 'expired') {
            await this.context.globalState.update(LICENSE_STORAGE_KEY, rawKey.trim().replace(/\s+/g, ''));
            this.updateStatusBar();
        }
        return result;
    }

    public async clearLicenseKey(): Promise<void> {
        await this.context.globalState.update(LICENSE_STORAGE_KEY, undefined);
        this.updateStatusBar();
    }

    public updateStatusBar(): void {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const lic = this.getCurrentLicense();
        if (lic.status === 'valid' && lic.payload) {
            const planLabel = lic.payload.plan === 'team'
                ? 'Team'
                : lic.payload.plan === 'commercial'
                    ? 'Pro'
                    : (isRu ? 'Personal' : 'Personal');
            const titleLabel = lic.payload.plan === 'personal'
                ? (isRu ? 'Бесплатная персональная лицензия Chronex' : 'Chronex Free Personal License')
                : (isRu ? 'Коммерческая лицензия Chronex' : 'Chronex Commercial License');
            this.statusBarItem.text = `$(verified) Chronex ${planLabel}`;
            this.statusBarItem.tooltip = isRu
                ? `${titleLabel}\nВладелец: ${lic.payload.licensee}\nМест: ${lic.payload.seats || 1}${lic.payload.expiresAt ? `\nДействительна до: ${lic.payload.expiresAt.slice(0, 10)}` : ''}`
                : `${titleLabel}\nLicensed to: ${lic.payload.licensee}\nSeats: ${lic.payload.seats || 1}${lic.payload.expiresAt ? `\nValid until: ${lic.payload.expiresAt.slice(0, 10)}` : ''}`;
            this.statusBarItem.show();
        } else if (lic.status === 'expired' && lic.payload) {
            this.statusBarItem.text = `$(warning) Chronex (${isRu ? 'Лицензия истекла' : 'License Expired'})`;
            this.statusBarItem.tooltip = isRu
                ? `Срок действия коммерческой лицензии (${lic.payload.licensee}) истёк. Нажмите для управления.`
                : `Commercial license for ${lic.payload.licensee} has expired. Click to manage.`;
            this.statusBarItem.show();
        } else {
            // Keep status bar clean in Personal (Free) mode; accessible via Command Palette anytime.
            this.statusBarItem.hide();
        }
    }

    public async showManageDialog(): Promise<void> {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        const current = this.getCurrentLicense();

        let statusDetail: string;
        if (current.status === 'valid' && current.payload) {
            const p = current.payload;
            const exp = p.expiresAt ? p.expiresAt.slice(0, 10) : (isRu ? 'бессрочно' : 'perpetual');
            const planText = p.plan === 'team'
                ? (isRu ? 'Командная' : 'Team')
                : p.plan === 'commercial'
                    ? (isRu ? 'Коммерческая' : 'Commercial')
                    : (isRu ? 'Личная (бесплатная)' : 'Personal (Free)');
            statusDetail = isRu
                ? `Активна (${planText}): ${p.licensee} · Мест: ${p.seats || 1} · До: ${exp}`
                : `Active (${planText}): ${p.licensee} · Seats: ${p.seats || 1} · Until: ${exp}`;
        } else if (current.status === 'expired' && current.payload) {
            const exp = current.payload.expiresAt ? current.payload.expiresAt.slice(0, 10) : '';
            statusDetail = isRu
                ? `Истекла (${current.payload.licensee}, до ${exp})`
                : `Expired (${current.payload.licensee}, ended ${exp})`;
        } else {
            statusDetail = isRu
                ? 'Личная (Бесплатно · без ключа · для некоммерческого и учебного использования)'
                : 'Personal (Free · unregistered · for non-commercial & educational use)';
        }

        const items: Array<vscode.QuickPickItem & { action: 'free' | 'enter' | 'remove' | 'buy' }> = [];

        if (current.status === 'personal') {
            items.push({
                label: `$(sparkle) ${isRu ? 'Получить бесплатную лицензию Personal (1 клик)' : 'Get Free Personal License (1-Click)'}`,
                description: isRu ? 'Мгновенная регистрация для личного/учебного использования' : 'Instant key for personal, OSS & educational use',
                action: 'free'
            });
        }

        items.push(
            {
                label: `$(key) ${isRu ? 'Ввести лицензионный ключ' : 'Enter Commercial License Key'}`,
                description: isRu ? 'Офлайн-проверка Ed25519 (без отправки данных)' : '100% offline Ed25519 verification',
                action: 'enter'
            },
            {
                label: `$(globe) ${isRu ? 'Приобрести коммерческую лицензию (€5/мес или €49/год)' : 'Get a Commercial License (€5/mo or €49/yr)'}`,
                description: 'https://chronexplorer.dev/#pricing',
                action: 'buy'
            }
        );

        if (current.status === 'valid' || current.status === 'expired' || current.status === 'invalid') {
            items.push({
                label: `$(trash) ${isRu ? 'Удалить сохранённый ключ' : 'Remove Saved License Key'}`,
                description: isRu ? 'Вернуться в бесплатный режим Personal' : 'Switch back to Personal (Free) mode',
                action: 'remove'
            });
        }

        const picked = await vscode.window.showQuickPick(items, {
            title: isRu ? 'Лицензия Chronex' : 'Chronex License',
            placeHolder: statusDetail
        });

        if (!picked) { return; }

        if (picked.action === 'free') {
            await this.requestOneClickPersonalLicense();
            return;
        }

        if (picked.action === 'buy') {
            vscode.env.openExternal(vscode.Uri.parse('https://chronexplorer.dev/#pricing'));
            return;
        }

        if (picked.action === 'remove') {
            await this.clearLicenseKey();
            vscode.window.showInformationMessage(
                isRu ? 'Лицензионный ключ удалён. Активен режим Personal (бесплатный).' : 'License key removed. Switched to Personal (Free) mode.'
            );
            return;
        }

        if (picked.action === 'enter') {
            const rawKey = await vscode.window.showInputBox({
                title: isRu ? 'Активация лицензии Chronex' : 'Activate Chronex License',
                prompt: isRu ? 'Вставьте лицензионный ключ формата CHX1....' : 'Paste your CHX1.... license key',
                placeHolder: 'CHX1.eyJsaWNlbnNlZSI6...',
                ignoreFocusOut: true
            });
            if (!rawKey) { return; }

            const res = await this.setLicenseKey(rawKey);
            if (res.status === 'valid' && res.payload) {
                vscode.window.showInformationMessage(
                    isRu
                        ? `Лицензия активирована для: ${res.payload.licensee} (${res.payload.seats || 1} мест). Спасибо за поддержку Chronex!`
                        : `License activated for ${res.payload.licensee} (${res.payload.seats || 1} seat(s)). Thank you for supporting Chronex!`
                );
            } else if (res.status === 'expired' && res.payload) {
                vscode.window.showWarningMessage(
                    isRu
                        ? `Ключ для ${res.payload.licensee} принят, но срок его действия истёк (${res.payload.expiresAt?.slice(0, 10)}).`
                        : `Key for ${res.payload.licensee} was recognized, but has expired (${res.payload.expiresAt?.slice(0, 10)}).`
                );
            } else {
                vscode.window.showErrorMessage(
                    isRu
                        ? 'Некорректный лицензионный ключ. Проверьте, что ключ скопирован полностью.'
                        : 'Invalid license key. Please verify that the entire key was copied correctly.'
                );
            }
        }
    }

    private async requestOneClickPersonalLicense(): Promise<void> {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: isRu ? 'Получение бесплатной лицензии Chronex...' : 'Issuing free Chronex Personal license...',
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
                            isRu
                                ? 'Бесплатная персональная лицензия Chronex активирована! Спасибо, что пользуетесь Chronex.'
                                : 'Chronex Free Personal License activated! Thank you for using Chronex.'
                        );
                    } else {
                        throw new Error('Signature verification failed');
                    }
                } catch {
                    vscode.window.showWarningMessage(
                        isRu
                            ? 'Не удалось получить ключ с chronexplorer.dev. Расширение продолжает работать бесплатно в личном режиме.'
                            : 'Could not reach chronexplorer.dev to issue a key. Chronex continues working normally in free personal mode.'
                    );
                }
            }
        );
    }
}
