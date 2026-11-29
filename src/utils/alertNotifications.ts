import { AlertRule, StockQuote } from '../types';

export type AlertSoundTone = 'chime' | 'bell' | 'urgent';

export interface AlertSoundPreferences {
  soundEnabled: boolean;
  volume: number; // 0 to 1
  tone: AlertSoundTone;
  desktopNotificationsEnabled: boolean;
}

export const DEFAULT_ALERT_SOUND_PREFS: AlertSoundPreferences = {
  soundEnabled: true,
  volume: 0.75,
  tone: 'bell',
  desktopNotificationsEnabled: true
};

const STORAGE_KEY = 'alphaquant_alert_sound_prefs_v1';

export function readAlertSoundPreferences(): AlertSoundPreferences {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return DEFAULT_ALERT_SOUND_PREFS;
    }
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_ALERT_SOUND_PREFS;
    const parsed = JSON.parse(raw);
    const tone: AlertSoundTone =
      parsed.tone === 'chime' || parsed.tone === 'bell' || parsed.tone === 'urgent'
        ? parsed.tone
        : DEFAULT_ALERT_SOUND_PREFS.tone;
    const volume =
      typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
        ? Math.min(1, Math.max(0, parsed.volume))
        : DEFAULT_ALERT_SOUND_PREFS.volume;
    return {
      soundEnabled: typeof parsed.soundEnabled === 'boolean' ? parsed.soundEnabled : DEFAULT_ALERT_SOUND_PREFS.soundEnabled,
      volume,
      tone,
      desktopNotificationsEnabled:
        typeof parsed.desktopNotificationsEnabled === 'boolean'
          ? parsed.desktopNotificationsEnabled
          : DEFAULT_ALERT_SOUND_PREFS.desktopNotificationsEnabled
    };
  } catch {
    return DEFAULT_ALERT_SOUND_PREFS;
  }
}

export function writeAlertSoundPreferences(prefs: AlertSoundPreferences): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export interface PriceAlertTriggerResult {
  triggered: boolean;
  message: string;
  severity: 'Warning' | 'High Risk' | 'Critical Tail Risk';
  currentPrice?: number;
  thresholdValue?: number;
}

export function isPriceAlertRule(alert: AlertRule): boolean {
  return (
    alert.type === 'price_above' ||
    alert.type === 'price_below' ||
    alert.type === 'percentage_change'
  );
}

export function evaluatePriceAlertTrigger(
  alert: AlertRule,
  quote: Pick<StockQuote, 'ticker' | 'price' | 'changePercent' | 'currency'>
): PriceAlertTriggerResult {
  if (!alert.enabled || !quote || !Number.isFinite(quote.price)) {
    return { triggered: false, message: '', severity: 'Warning' };
  }

  const currencyLabel = quote.currency || 'USD';
  const formattedPrice = `${currencyLabel} ${quote.price.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;

  if (alert.type === 'price_above' && alert.threshold !== undefined && Number.isFinite(alert.threshold)) {
    if (quote.price >= alert.threshold) {
      return {
        triggered: true,
        severity: 'High Risk',
        currentPrice: quote.price,
        thresholdValue: alert.threshold,
        message: `Price breakout triggered for ${alert.ticker}: live price ${formattedPrice} reached target >= ${currencyLabel} ${alert.threshold.toLocaleString()}`
      };
    }
    return { triggered: false, message: '', severity: 'Warning' };
  }

  if (alert.type === 'price_below' && alert.threshold !== undefined && Number.isFinite(alert.threshold)) {
    if (quote.price <= alert.threshold) {
      return {
        triggered: true,
        severity: 'Critical Tail Risk',
        currentPrice: quote.price,
        thresholdValue: alert.threshold,
        message: `Stop-loss / support breach triggered for ${alert.ticker}: live price ${formattedPrice} fell to <= ${currencyLabel} ${alert.threshold.toLocaleString()}`
      };
    }
    return { triggered: false, message: '', severity: 'Warning' };
  }

  if (alert.type === 'percentage_change') {
    const targetPct = alert.percentChangeThreshold ?? alert.threshold;
    if (targetPct !== undefined && Number.isFinite(targetPct) && Number.isFinite(quote.changePercent)) {
      const absMove = Math.abs(quote.changePercent);
      const absTarget = Math.abs(targetPct);
      if (absMove >= absTarget) {
        const sign = quote.changePercent >= 0 ? '+' : '';
        return {
          triggered: true,
          severity: 'High Risk',
          currentPrice: quote.price,
          thresholdValue: absTarget,
          message: `Intraday move alert for ${alert.ticker}: ${sign}${quote.changePercent.toFixed(2)}% at ${formattedPrice} (threshold >= ${absTarget.toFixed(2)}%)`
        };
      }
    }
  }

  return { triggered: false, message: '', severity: 'Warning' };
}

let sharedAudioCtx: AudioContext | null = null;

function getOrCreateAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx();
  }
  return sharedAudioCtx;
}

export async function unlockAlertAudioContext(): Promise<boolean> {
  try {
    const ctx = getOrCreateAudioContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    return ctx.state === 'running';
  } catch {
    return false;
  }
}

export interface PlayAlertSoundResult {
  played: boolean;
  blockedByAutoplay: boolean;
  unsupported: boolean;
}

/**
 * Synthesizes an audible notification chime using the Web Audio API.
 * Uses multi-harmonic oscillators with smooth gain envelopes so no external audio files are needed.
 */
export async function playAlertSound(
  tone: AlertSoundTone = 'bell',
  volume = 0.75
): Promise<PlayAlertSoundResult> {
  const safeVol = Math.min(1, Math.max(0, volume));
  if (safeVol <= 0.001) {
    return { played: false, blockedByAutoplay: false, unsupported: false };
  }

  const ctx = getOrCreateAudioContext();
  if (!ctx) {
    return { played: false, blockedByAutoplay: false, unsupported: true };
  }

  try {
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (ctx.state !== 'running') {
      return { played: false, blockedByAutoplay: true, unsupported: false };
    }

    const now = ctx.currentTime;
    const scheduleNote = (
      freq: number,
      startOffsetSec: number,
      durationSec: number,
      type: OscillatorType,
      noteGainScale: number
    ) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now + startOffsetSec);

      const peak = Math.max(0.01, Math.min(0.45, safeVol * 0.35 * noteGainScale));
      gain.gain.setValueAtTime(0.0001, now + startOffsetSec);
      gain.gain.linearRampToValueAtTime(peak, now + startOffsetSec + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffsetSec + durationSec);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffsetSec);
      osc.stop(now + startOffsetSec + durationSec + 0.02);
    };

    if (tone === 'bell') {
      // Crisp institutional desk bell: A5 + E6 harmonic pair repeated once
      scheduleNote(880, 0, 0.28, 'sine', 1.0);
      scheduleNote(1318.51, 0.01, 0.28, 'triangle', 0.45);
      scheduleNote(1046.5, 0.16, 0.36, 'sine', 0.9);
      scheduleNote(1567.98, 0.17, 0.34, 'triangle', 0.4);
    } else if (tone === 'urgent') {
      // Distinct dual-pulse warning alert for downside stop-loss breaches
      scheduleNote(783.99, 0, 0.16, 'triangle', 1.0);
      scheduleNote(587.33, 0.14, 0.18, 'triangle', 0.95);
      scheduleNote(783.99, 0.34, 0.16, 'triangle', 1.0);
      scheduleNote(587.33, 0.48, 0.24, 'triangle', 0.95);
    } else {
      // Ascending C-major harmonic chime (C5 -> E5 -> G5)
      scheduleNote(523.25, 0, 0.24, 'sine', 0.9);
      scheduleNote(659.25, 0.11, 0.26, 'sine', 0.95);
      scheduleNote(783.99, 0.22, 0.4, 'sine', 1.0);
    }

    return { played: true, blockedByAutoplay: false, unsupported: false };
  } catch {
    return { played: false, blockedByAutoplay: true, unsupported: false };
  }
}

export type BrowserNotificationPermissionState = NotificationPermission | 'unsupported';

export function getBrowserNotificationPermission(): BrowserNotificationPermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return window.Notification.permission;
}

export async function requestBrowserNotificationPermission(): Promise<BrowserNotificationPermissionState> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  try {
    return await window.Notification.requestPermission();
  } catch {
    return window.Notification.permission;
  }
}

export function dispatchBrowserNotification(
  title: string,
  body: string,
  tag?: string
): boolean {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return false;
  }
  if (window.Notification.permission !== 'granted') {
    return false;
  }
  try {
    const notification = new window.Notification(title, {
      body,
      tag,
      silent: false
    });
    notification.onclick = () => {
      try {
        window.focus();
        notification.close();
      } catch {
        // ignore focus errors inside embedded iframes
      }
    };
    return true;
  } catch {
    return false;
  }
}
