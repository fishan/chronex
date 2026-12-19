// src/services/FeedbackService.ts
/*
 * Copyright (c) 2025-present Aleks Fishan. All rights reserved.
 * This code is proprietary and is not licensed for reuse without explicit permission.
 * Free for personal, educational, and non-commercial use.
 * Commercial use requires a paid license. See LICENSE.md for details.
 */

import * as vscode from 'vscode';

const FEEDBACK_ENDPOINT = 'https://chronexplorer.dev/api/feedback';
const CONTACT_PAGE_URL = 'https://chronexplorer.dev/#contact';

export class FeedbackService {
    constructor(private readonly context: vscode.ExtensionContext) {}

    public async showSendFeedbackDialog(): Promise<void> {
        const isRu = (vscode.env.language || '').toLowerCase().startsWith('ru');

        const topicPick = await vscode.window.showQuickPick(
            [
                {
                    label: `$(lightbulb) ${isRu ? 'Предложение / новая функция' : 'Feature Request / Suggestion'}`,
                    value: 'feature'
                },
                {
                    label: `$(bug) ${isRu ? 'Сообщение об ошибке' : 'Bug Report'}`,
                    value: 'bug'
                },
                {
                    label: `$(key) ${isRu ? 'Коммерческая / командная лицензия' : 'Commercial / Team License'}`,
                    value: 'license'
                },
                {
                    label: `$(comment-discussion) ${isRu ? 'Общий вопрос' : 'General Question'}`,
                    value: 'other'
                }
            ],
            {
                title: isRu ? 'Обратная связь Chronex (1/3)' : 'Chronex Feedback (1/3)',
                placeHolder: isRu ? 'Выберите тему обращения' : 'Select feedback topic'
            }
        );
        if (!topicPick) { return; }

        const message = await vscode.window.showInputBox({
            title: isRu ? 'Обратная связь Chronex (2/3)' : 'Chronex Feedback (2/3)',
            prompt: isRu ? 'Опишите ваше предложение, ошибку или вопрос' : 'Describe your suggestion, issue, or question',
            placeHolder: isRu ? 'Введите текст сообщения...' : 'Type your message...',
            ignoreFocusOut: true,
            validateInput: (val) => {
                if (!val || val.trim().length < 5) {
                    return isRu ? 'Пожалуйста, введите хотя бы 5 символов.' : 'Please enter at least 5 characters.';
                }
                return null;
            }
        });
        if (!message) { return; }

        const email = await vscode.window.showInputBox({
            title: isRu ? 'Обратная связь Chronex (3/3)' : 'Chronex Feedback (3/3)',
            prompt: isRu ? 'Ваш Email для ответа (необязательно)' : 'Your email for a reply (optional)',
            placeHolder: 'you@example.com',
            ignoreFocusOut: true
        });
        if (email === undefined) { return; }

        const extVersion = this.context.extension?.packageJSON?.version || 'unknown';
        const payload = {
            topic: topicPick.value,
            email: email.trim(),
            message: message.trim(),
            source: 'vscode-extension',
            meta: {
                chronexVersion: extVersion,
                vscodeVersion: vscode.version,
                platform: process.platform,
                language: vscode.env.language
            }
        };

        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: isRu ? 'Отправка сообщения в Chronex...' : 'Sending feedback to Chronex...',
                cancellable: false
            },
            async () => {
                try {
                    const resp = await fetch(FEEDBACK_ENDPOINT, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload)
                    });
                    if (resp.ok) {
                        vscode.window.showInformationMessage(
                            isRu ? 'Спасибо! Ваше сообщение отправлено автору Chronex.' : 'Thank you! Your feedback has been sent to the Chronex author.'
                        );
                        return;
                    }
                    throw new Error(`HTTP ${resp.status}`);
                } catch {
                    const openBtn = isRu ? 'Открыть форму на сайте' : 'Open Web Form';
                    const choice = await vscode.window.showWarningMessage(
                        isRu
                            ? 'Не удалось отправить сообщение напрямую. Вы можете отправить его через форму на chronexplorer.dev.'
                            : 'Could not send feedback directly. You can submit it via the web form on chronexplorer.dev.',
                        openBtn
                    );
                    if (choice === openBtn) {
                        vscode.env.openExternal(vscode.Uri.parse(CONTACT_PAGE_URL));
                    }
                }
            }
        );
    }
}
