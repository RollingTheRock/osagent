// Copyright (C) 2026 RollingTheRock
// SPDX-License-Identifier: GPL-3.0-only

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import type { AiSettings } from '@/store/settingsStore';

type AiTabProps = {
    ai: AiSettings;
    updateAi: <K extends keyof AiSettings>(key: K, value: AiSettings[K]) => void;
    onRequestEnableAiConfirm: () => void;
};

export const AiTab = ({
    ai,
    updateAi,
    onRequestEnableAiConfirm,
}: AiTabProps) => {
    const { t } = useTranslation();
    const { error: toastError } = useToast();
    const [hasKey, setHasKey] = useState(false);
    const [keyInput, setKeyInput] = useState('');
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        api.hasAiApiKey()
            .then(setHasKey)
            .catch(() => setHasKey(false));
    }, []);

    const handleBaseUrlChange = async (value: string) => {
        updateAi('baseUrl', value);
        try {
            await api.setLlmConfig({ baseUrl: value });
        } catch (err) {
            toastError(String(err));
        }
    };

    const handleModelChange = async (value: string) => {
        updateAi('model', value);
        try {
            await api.setLlmConfig({ model: value });
        } catch (err) {
            toastError(String(err));
        }
    };

    const handleSaveKey = async () => {
        if (!keyInput.trim()) return;
        setSaving(true);
        try {
            await api.setAiApiKey(keyInput.trim());
            await api.setLlmConfig({ apiKey: keyInput.trim() });
            setKeyInput('');
            setHasKey(true);
        } catch (err) {
            toastError(String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleDeleteKey = async () => {
        try {
            await api.deleteAiApiKey();
            await api.setLlmConfig({ apiKey: '' });
            setHasKey(false);
        } catch (err) {
            toastError(String(err));
        }
    };

    return (
        <div className="space-y-8 animate-in fade-in slide-in-from-bottom-2 duration-300">
            <div>
                <h3 className="text-2xl font-medium text-theme-text-heading mb-2">{t('settings_view.ai.title')}</h3>
            </div>
            <Separator />

            <div className="rounded-lg border border-theme-border bg-theme-bg-card p-5">
                <h4 className="text-sm font-medium text-theme-text mb-4 uppercase tracking-wider">{t('settings_view.ai.general')}</h4>

                <div className="flex items-center justify-between mb-6">
                    <Label className="text-theme-text">{t('settings_view.ai.enable')}</Label>
                    <Checkbox
                        id="ai-enabled"
                        checked={ai.enabled}
                        onCheckedChange={(checked) => {
                            if (checked && !ai.enabledConfirmed) {
                                onRequestEnableAiConfirm();
                            } else {
                                updateAi('enabled', !!checked);
                            }
                        }}
                    />
                </div>

                <Separator className="my-6 opacity-50" />

                <div className={ai.enabled ? '' : 'opacity-50 pointer-events-none'}>
                    <div className="grid gap-4 max-w-3xl">
                        <div className="grid gap-1">
                            <Label className="text-xs text-theme-text-muted">{t('settings_view.ai.base_url')}</Label>
                            <Input
                                value={ai.baseUrl}
                                onChange={(event) => handleBaseUrlChange(event.target.value)}
                                className="bg-theme-bg h-8 text-xs"
                            />
                        </div>
                        <div className="grid gap-1">
                            <Label className="text-xs text-theme-text-muted">{t('settings_view.ai.model')}</Label>
                            <Input
                                value={ai.model}
                                onChange={(event) => handleModelChange(event.target.value)}
                                className="bg-theme-bg h-8 text-xs"
                            />
                        </div>
                        <div className="grid gap-1">
                            <Label className="text-xs text-theme-text-muted">{t('settings_view.ai.api_key')}</Label>
                            {hasKey ? (
                                <div className="flex items-center gap-2">
                                    <div className="flex-1 h-8 px-2 flex items-center bg-theme-bg-card border border-theme-border/50 rounded text-theme-text-muted text-xs italic">
                                        ••••••••••••••••
                                    </div>
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        className="text-red-400 hover:text-red-300 hover:bg-red-400/10 h-8 text-xs"
                                        onClick={handleDeleteKey}
                                    >
                                        {t('settings_view.ai.remove')}
                                    </Button>
                                </div>
                            ) : (
                                <div className="flex gap-2">
                                    <Input
                                        type="password"
                                        placeholder="sk-..."
                                        className="flex-1 bg-theme-bg h-8 text-xs"
                                        value={keyInput}
                                        onChange={(event) => setKeyInput(event.target.value)}
                                    />
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        className="h-8 text-xs"
                                        disabled={!keyInput.trim() || saving}
                                        onClick={handleSaveKey}
                                    >
                                        {saving ? t('settings_view.ai.saving') : t('settings_view.ai.save')}
                                    </Button>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};
