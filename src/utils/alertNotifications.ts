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
export const ALERT_SOUND_PREFS_EVENT = 'alphaquant:alert-sound-prefs-changed';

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
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent<AlertSoundPreferences>(ALERT_SOUND_PREFS_EVENT, { detail: prefs }));
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function setGlobalSoundMuted(muted: boolean): AlertSoundPreferences {
  const current = readAlertSoundPreferences();
  const next: AlertSoundPreferences = {
    ...current,
    soundEnabled: !muted
  };
  writeAlertSoundPreferences(next);
  return next;
}

export function subscribeAlertSoundPreferences(
  listener: (prefs: AlertSoundPreferences) => void
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onCustom = (event: Event) => {
    const customEvent = event as CustomEvent<AlertSoundPreferences>;
    listener(customEvent.detail ?? readAlertSoundPreferences());
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) {
      listener(readAlertSoundPreferences());
    }
  };
  window.addEventListener(ALERT_SOUND_PREFS_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(ALERT_SOUND_PREFS_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

export function canToggleAlertRules(permission: BrowserNotificationPermissionState): boolean {
  return permission !== 'default';
}

export interface TriggeredAlertEvent {
  id: string;
  alertId: string;
  ticker: string;
  message: string;
  severity: 'Warning' | 'High Risk' | 'Critical Tail Risk';
  triggeredAt: string;
  soundPlayed: boolean;
  desktopNotified: boolean;
  acknowledged: boolean;
  isSimulation?: boolean;
}

export const TRIGGERED_ALERTS_STORAGE_KEY = 'alphaquant_triggered_alerts_v1';
export const TRIGGERED_ALERTS_EVENT = 'alphaquant:triggered-alerts-changed';
export const ALERT_RETRIGGER_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_TRIGGERED_HISTORY = 50;

const sharedTriggerCooldowns = new Map<string, number>();

export function shouldTriggerWithCooldown(
  cooldownKey: string,
  nowMs = Date.now(),
  force = false
): boolean {
  if (force) {
    sharedTriggerCooldowns.set(cooldownKey, nowMs);
    return true;
  }
  const lastFired = sharedTriggerCooldowns.get(cooldownKey);
  if (lastFired !== undefined && nowMs - lastFired < ALERT_RETRIGGER_COOLDOWN_MS) {
    return false;
  }
  sharedTriggerCooldowns.set(cooldownKey, nowMs);
  return true;
}

export function clearTriggerCooldowns(): void {
  sharedTriggerCooldowns.clear();
}

export function isSameLocalCalendarDay(
  isoTimestamp: string,
  referenceDate = new Date()
): boolean {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return false;
  return (
    parsed.getFullYear() === referenceDate.getFullYear() &&
    parsed.getMonth() === referenceDate.getMonth() &&
    parsed.getDate() === referenceDate.getDate()
  );
}

export function countTriggeredToday(
  events: TriggeredAlertEvent[],
  referenceDate = new Date()
): number {
  return events.filter((ev) => isSameLocalCalendarDay(ev.triggeredAt, referenceDate)).length;
}

export function countUnacknowledgedTriggeredAlerts(events: TriggeredAlertEvent[]): number {
  return events.filter((ev) => !ev.acknowledged).length;
}

export function readTriggeredAlertHistory(): TriggeredAlertEvent[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return [];
    }
    const raw = window.localStorage.getItem(TRIGGERED_ALERTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item.id === 'string' && typeof item.ticker === 'string')
      .map((item) => ({
        id: String(item.id),
        alertId: String(item.alertId || ''),
        ticker: String(item.ticker),
        message: String(item.message || ''),
        severity:
          item.severity === 'Critical Tail Risk' || item.severity === 'High Risk'
            ? item.severity
            : 'Warning',
        triggeredAt: String(item.triggeredAt || new Date().toISOString()),
        soundPlayed: Boolean(item.soundPlayed),
        desktopNotified: Boolean(item.desktopNotified),
        acknowledged: Boolean(item.acknowledged),
        isSimulation: Boolean(item.isSimulation)
      }));
  } catch {
    return [];
  }
}

export function writeTriggeredAlertHistory(events: TriggeredAlertEvent[]): void {
  const trimmed = events.slice(0, MAX_TRIGGERED_HISTORY);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(TRIGGERED_ALERTS_STORAGE_KEY, JSON.stringify(trimmed));
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent<TriggeredAlertEvent[]>(TRIGGERED_ALERTS_EVENT, { detail: trimmed }));
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function recordTriggeredAlert(
  event: Omit<TriggeredAlertEvent, 'id' | 'triggeredAt' | 'acknowledged'> & {
    id?: string;
    triggeredAt?: string;
    acknowledged?: boolean;
  }
): TriggeredAlertEvent[] {
  const entry: TriggeredAlertEvent = {
    ...event,
    id: event.id || `${event.alertId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    triggeredAt: event.triggeredAt || new Date().toISOString(),
    acknowledged: event.acknowledged ?? false
  };
  const next = [entry, ...readTriggeredAlertHistory()].slice(0, MAX_TRIGGERED_HISTORY);
  writeTriggeredAlertHistory(next);
  return next;
}

export function acknowledgeTriggeredAlert(eventId: string): TriggeredAlertEvent[] {
  const next = readTriggeredAlertHistory().map((ev) =>
    ev.id === eventId ? { ...ev, acknowledged: true } : ev
  );
  writeTriggeredAlertHistory(next);
  return next;
}

export function acknowledgeAllTriggeredAlerts(): TriggeredAlertEvent[] {
  const next = readTriggeredAlertHistory().map((ev) =>
    ev.acknowledged ? ev : { ...ev, acknowledged: true }
  );
  writeTriggeredAlertHistory(next);
  return next;
}

export function clearTriggeredAlertHistory(): TriggeredAlertEvent[] {
  writeTriggeredAlertHistory([]);
  return [];
}

export function subscribeTriggeredAlertHistory(
  listener: (events: TriggeredAlertEvent[]) => void
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onCustom = (event: Event) => {
    const customEvent = event as CustomEvent<TriggeredAlertEvent[]>;
    listener(customEvent.detail ?? readTriggeredAlertHistory());
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === TRIGGERED_ALERTS_STORAGE_KEY) {
      listener(readTriggeredAlertHistory());
    }
  };
  window.addEventListener(TRIGGERED_ALERTS_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(TRIGGERED_ALERTS_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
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

export function isMeanReversionAlertRule(alert: AlertRule): boolean {
  return alert.type === 'mean_reversion';
}

export function evaluateMeanReversionTrigger(
  alert: AlertRule,
  quote: Pick<StockQuote, 'ticker' | 'price' | 'currency'>,
  movingAveragePrice: number
): PriceAlertTriggerResult & { deviationPct?: number } {
  if (
    !alert.enabled ||
    alert.type !== 'mean_reversion' ||
    !quote ||
    !Number.isFinite(quote.price) ||
    !Number.isFinite(movingAveragePrice) ||
    movingAveragePrice <= 0
  ) {
    return { triggered: false, message: '', severity: 'Warning' };
  }

  const targetDeviation = Math.abs(alert.maDeviationPct ?? alert.threshold ?? 4.0);
  const lookback = alert.maLookbackDays || 20;
  const deviationPct = ((quote.price - movingAveragePrice) / movingAveragePrice) * 100;
  const currencyLabel = quote.currency || 'USD';
  const formattedPrice = `${currencyLabel} ${quote.price.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
  const formattedMa = `${currencyLabel} ${movingAveragePrice.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;

  if (Math.abs(deviationPct) >= targetDeviation) {
    const sign = deviationPct >= 0 ? '+' : '';
    return {
      triggered: true,
      severity: alert.riskSeverity || 'Warning',
      currentPrice: quote.price,
      thresholdValue: targetDeviation,
      deviationPct,
      message: `Mean Reversion signal for ${alert.ticker}: price ${formattedPrice} is ${sign}${deviationPct.toFixed(2)}% from ${lookback}D SMA ${formattedMa} (threshold >= ±${targetDeviation.toFixed(1)}%)`
    };
  }

  return { triggered: false, message: '', severity: 'Warning', deviationPct };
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
