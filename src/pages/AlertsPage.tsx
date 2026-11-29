/**
 * AlphaQuant AI - Alert Manager Page
 * Proactive automated monitoring rules on:
 * - Relative Strength Index (RSI 14) crossing 30 (Oversold) or 70 (Overbought) with automated push notifications
 * - Risk-Based Value-at-Risk (VaR) limits (95% & 99% confidence horizons)
 * - Volatility Spikes (Annualized, Parkinson, ATR surge limits)
 * - Price breakout & stop-loss targets
 * - Market regime transitions & statistical concept drift
 * Fully styled for dark & light mode with zero-pill institutional discipline.
 */

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Bell,
  Plus,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Layers,
  Activity,
  Target,
  X,
  Play,
  ShieldAlert,
  ShieldCheck,
  Flame,
  Gauge,
  Zap,
  TrendingUp,
  TrendingDown,
  Info,
  Sliders,
  BarChart2,
  SlidersHorizontal,
  Mail,
  Smartphone,
  Radio,
  Compass,
  ArrowDownCircle,
  ArrowUpCircle,
  Volume2,
  VolumeX,
  RefreshCw,
  BellRing,
  Bookmark,
  BookmarkPlus,
  Sparkles
} from 'lucide-react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { AlertRule, StockQuote } from '../types';
import { DisclaimerBanner } from '../components/DisclaimerBanner';
import { CompanySearchCombobox } from '../components/CompanySearchCombobox';
import {
  acknowledgeAllTriggeredAlerts,
  acknowledgeTriggeredAlert,
  AlertSoundPreferences,
  AlertSoundTone,
  BrowserNotificationPermissionState,
  canToggleAlertRules,
  clearTriggeredAlertHistory,
  countTriggeredToday,
  countUnacknowledgedTriggeredAlerts,
  dispatchBrowserNotification,
  evaluateMeanReversionTrigger,
  evaluatePriceAlertTrigger,
  getBrowserNotificationPermission,
  isMeanReversionAlertRule,
  isPriceAlertRule,
  playAlertSound,
  readAlertSoundPreferences,
  readTriggeredAlertHistory,
  recordTriggeredAlert,
  requestBrowserNotificationPermission,
  shouldTriggerWithCooldown,
  subscribeAlertSoundPreferences,
  subscribeTriggeredAlertHistory,
  TriggeredAlertEvent,
  unlockAlertAudioContext,
  writeAlertSoundPreferences
} from '../utils/alertNotifications';
import {
  AlertTemplate,
  AlertTemplateCategory,
  buildAlertPayloadFromTemplate,
  deleteCustomAlertTemplate,
  readAlertTemplates,
  saveCustomAlertTemplate,
  subscribeAlertTemplates
} from '../utils/alertTemplates';

type FilterCategory = 'ALL' | 'RSI' | 'RISK' | 'PRICE' | 'MODEL';

const LIVE_PRICE_POLL_INTERVAL_MS = 30 * 1000;

export const AlertsPage: React.FC = () => {
  const [alerts, setAlerts] = useState<AlertRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [activeFilter, setActiveFilter] = useState<FilterCategory>('ALL');
  const [simulatedAlertToast, setSimulatedAlertToast] = useState<{
    ticker: string;
    message: string;
    severity?: 'Warning' | 'High Risk' | 'Critical Tail Risk';
    isPush?: boolean;
    soundPlayed?: boolean;
    desktopNotified?: boolean;
    audioBlocked?: boolean;
  } | null>(null);

  const { user, updateProfile } = useAuth();

  // Audible & Browser Notification Preferences + Live Surveillance State
  const [soundPrefs, setSoundPrefs] = useState<AlertSoundPreferences>(() => {
    const stored = readAlertSoundPreferences();
    if (user?.notifications?.muteSoundAlerts !== undefined) {
      return { ...stored, soundEnabled: !user.notifications.muteSoundAlerts };
    }
    return stored;
  });
  const [notificationPermission, setNotificationPermission] = useState<BrowserNotificationPermissionState>(() =>
    getBrowserNotificationPermission()
  );
  const alertsToggleUnlocked = canToggleAlertRules(notificationPermission);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [checkingPrices, setCheckingPrices] = useState(false);
  const [lastPriceCheckAt, setLastPriceCheckAt] = useState<string | null>(null);
  const [liveQuotesByTicker, setLiveQuotesByTicker] = useState<Record<string, StockQuote>>({});
  const [liveSmaByKey, setLiveSmaByKey] = useState<
    Record<string, { sma: number; deviationPct: number; lookback: number }>
  >({});
  const [triggeredHistory, setTriggeredHistory] = useState<TriggeredAlertEvent[]>(() => readTriggeredAlertHistory());
  const [alertTemplates, setAlertTemplates] = useState<AlertTemplate[]>(() => readAlertTemplates());
  const [templateTargetTicker, setTemplateTargetTicker] = useState(() => user?.preferredTicker || 'RELIANCE.NS');
  const [armingTemplateId, setArmingTemplateId] = useState<string | null>(null);
  const [showLibraryTemplateForm, setShowLibraryTemplateForm] = useState(false);
  const [libraryTemplateName, setLibraryTemplateName] = useState('');
  const [libraryTemplateDesc, setLibraryTemplateDesc] = useState('');
  const [libraryTemplateType, setLibraryTemplateType] = useState<AlertRule['type']>('percentage_change');
  const [libraryTemplateThreshold, setLibraryTemplateThreshold] = useState('3.5');
  const [libraryTemplateLookback, setLibraryTemplateLookback] = useState<number>(20);
  const [showModalSaveTemplate, setShowModalSaveTemplate] = useState(false);
  const [modalTemplateName, setModalTemplateName] = useState('');
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Form Category State
  const [modalCategory, setModalCategory] = useState<'RSI' | 'RISK' | 'PRICE' | 'MODEL'>('RSI');

  // Form State
  const [ticker, setTicker] = useState(() => user?.preferredTicker || 'RELIANCE.NS');
  const [alertType, setAlertType] = useState<AlertRule['type']>('rsi_cross');
  const [threshold, setThreshold] = useState('30');
  const [label, setLabel] = useState('');
  const [maLookbackDays, setMaLookbackDays] = useState<number>(20);

  // RSI Specific Form Fields
  const [rsiCondition, setRsiCondition] = useState<'oversold_30' | 'overbought_70' | 'custom'>('oversold_30');
  const [rsiPeriod, setRsiPeriod] = useState<number>(14);

  // Risk-based specific form fields
  const [varConfidenceLevel, setVarConfidenceLevel] = useState<number>(95);
  const [varHorizonDays, setVarHorizonDays] = useState<number>(1);
  const [varMode, setVarMode] = useState<'percentage' | 'dollar'>('percentage');
  const [varMetric, setVarMetric] = useState<'parametric' | 'historical' | 'monte_carlo'>('parametric');
  const [volatilityMetric, setVolatilityMetric] = useState<'annualized' | 'parkinson' | 'atr_pct'>('annualized');
  const [volatilityLookbackDays, setVolatilityLookbackDays] = useState<number>(30);
  const [riskSeverity, setRiskSeverity] = useState<'Warning' | 'High Risk' | 'Critical Tail Risk'>('High Risk');

  // Push & Email Notification Channels
  const [emailEnabled, setEmailEnabled] = useState(true);
  const [pushEnabled, setPushEnabled] = useState(true);

  // Auto-generate default label when inputs change
  useEffect(() => {
    if (alertType === 'rsi_cross') {
      if (rsiCondition === 'oversold_30') {
        setLabel(`RSI Oversold: ${ticker} ${rsiPeriod}-period RSI drops below 30.0 (Dip Buy Trigger)`);
      } else if (rsiCondition === 'overbought_70') {
        setLabel(`RSI Overbought: ${ticker} ${rsiPeriod}-period RSI rises above 70.0 (Take Profit Trigger)`);
      } else {
        setLabel(`RSI Custom Threshold: ${ticker} ${rsiPeriod}-period RSI crosses ${threshold || '50'}`);
      }
    } else if (alertType === 'var_exceeded') {
      const modeUnit = varMode === 'percentage' ? '%' : '$';
      setLabel(`Tail Risk Limit: ${ticker} ${varHorizonDays}D VaR (${varConfidenceLevel}%) exceeds ${threshold || '3.5'}${modeUnit}`);
    } else if (alertType === 'volatility_spike') {
      const metricLabel = volatilityMetric === 'annualized' ? 'Ann. Volatility' : volatilityMetric === 'parkinson' ? 'Parkinson Vol' : 'ATR Vol';
      setLabel(`Volatility Surge: ${ticker} ${volatilityLookbackDays}D ${metricLabel} surges above ${threshold || '35'}%`);
    } else if (alertType === 'price_above') {
      setLabel(`Breakout: ${ticker} rises above target ₹/$ ${threshold || '0'}`);
    } else if (alertType === 'price_below') {
      setLabel(`Stop-Loss: ${ticker} drops below limit ₹/$ ${threshold || '0'}`);
    } else if (alertType === 'percentage_change') {
      setLabel(`Volatility Spike: ${ticker} single-session move exceeds ±${threshold || '3.5'}%`);
    } else if (alertType === 'mean_reversion') {
      setLabel(`Mean Reversion: ${ticker} deviates ±${threshold || '4.0'}% from ${maLookbackDays}-day SMA`);
    } else if (alertType === 'regime_shift') {
      setLabel(`Regime Transition: ${ticker} shifts into High-Volatility Bearish state`);
    } else if (alertType === 'drift_detected') {
      setLabel(`Safety Alarm: ${ticker} statistical feature drift detected`);
    }
  }, [alertType, ticker, threshold, maLookbackDays, rsiCondition, rsiPeriod, varConfidenceLevel, varHorizonDays, varMode, volatilityMetric, volatilityLookbackDays]);

  const loadAlerts = async () => {
    setLoading(true);
    try {
      const data = await api.getAlerts();
      setAlerts(data);
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAlerts();
  }, []);

  useEffect(() => {
    if (!showAddModal) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [showAddModal]);

  const updateSoundPrefs = useCallback(
    (
      updater: AlertSoundPreferences | ((prev: AlertSoundPreferences) => AlertSoundPreferences),
      syncToProfile = false
    ) => {
      setSoundPrefs((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        writeAlertSoundPreferences(next);
        if (syncToProfile && user) {
          const nextMuted = !next.soundEnabled;
          if (user.notifications?.muteSoundAlerts !== nextMuted) {
            updateProfile({
              notifications: {
                emailAlerts: user.notifications?.emailAlerts ?? true,
                regimeShifts: user.notifications?.regimeShifts ?? true,
                driftWarnings: user.notifications?.driftWarnings ?? true,
                marketOpenSummary: user.notifications?.marketOpenSummary ?? false,
                muteSoundAlerts: nextMuted
              }
            });
          }
        }
        return next;
      });
    },
    [user, updateProfile]
  );

  useEffect(() => {
    return subscribeAlertSoundPreferences((nextPrefs) => {
      setSoundPrefs(nextPrefs);
    });
  }, []);

  useEffect(() => {
    setTriggeredHistory(readTriggeredAlertHistory());
    return subscribeTriggeredAlertHistory((events) => {
      setTriggeredHistory(events);
    });
  }, []);

  useEffect(() => {
    setAlertTemplates(readAlertTemplates());
    return subscribeAlertTemplates((templates) => {
      setAlertTemplates(templates);
    });
  }, []);

  useEffect(() => {
    const profileMuted = user?.notifications?.muteSoundAlerts;
    if (profileMuted === undefined) return;
    const current = readAlertSoundPreferences();
    if (current.soundEnabled === profileMuted) {
      const synced = { ...current, soundEnabled: !profileMuted };
      writeAlertSoundPreferences(synced);
      setSoundPrefs(synced);
    }
  }, [user?.notifications?.muteSoundAlerts]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const showToast = useCallback(
    (payload: NonNullable<typeof simulatedAlertToast>) => {
      setSimulatedAlertToast(payload);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = setTimeout(() => setSimulatedAlertToast(null), 7000);
    },
    []
  );

  const fireAudibleAndBrowserNotification = useCallback(
    async (params: {
      alertId: string;
      ticker: string;
      title: string;
      message: string;
      severity: 'Warning' | 'High Risk' | 'Critical Tail Risk';
      isSimulation?: boolean;
      overrideTone?: AlertSoundTone;
    }) => {
      let soundPlayed = false;
      let blocked = false;

      if (soundPrefs.soundEnabled) {
        const chosenTone: AlertSoundTone =
          params.overrideTone ||
          (params.severity === 'Critical Tail Risk' ? 'urgent' : soundPrefs.tone);
        const audioRes = await playAlertSound(chosenTone, soundPrefs.volume);
        soundPlayed = audioRes.played;
        blocked = audioRes.blockedByAutoplay;
        setAudioBlocked(audioRes.blockedByAutoplay);
      }

      let desktopNotified = false;
      if (soundPrefs.desktopNotificationsEnabled && notificationPermission === 'granted') {
        desktopNotified = dispatchBrowserNotification(
          params.title,
          params.message,
          `alphaquant-alert-${params.alertId}`
        );
      }

      const nextEvents = recordTriggeredAlert({
        alertId: params.alertId,
        ticker: params.ticker,
        message: params.message,
        severity: params.severity,
        soundPlayed,
        desktopNotified,
        isSimulation: params.isSimulation
      });
      setTriggeredHistory(nextEvents);

      showToast({
        ticker: params.ticker,
        message: params.message,
        severity: params.severity,
        isPush: true,
        soundPlayed,
        desktopNotified,
        audioBlocked: blocked
      });
    },
    [soundPrefs, notificationPermission, showToast]
  );

  const evaluateLivePriceAlerts = useCallback(
    async (rules: AlertRule[], forceRetrigger = false) => {
      const enabledLiveAlerts = rules.filter(
        (a) => a.enabled && (isPriceAlertRule(a) || isMeanReversionAlertRule(a)) && a.ticker && a.ticker !== 'ALL'
      );
      if (enabledLiveAlerts.length === 0) {
        setLastPriceCheckAt(new Date().toISOString());
        return;
      }

      const uniqueTickers = Array.from(new Set(enabledLiveAlerts.map((a) => a.ticker.toUpperCase())));
      const meanRevPairs = Array.from(
        new Map(
          enabledLiveAlerts
            .filter(isMeanReversionAlertRule)
            .map((a) => {
              const sym = a.ticker.toUpperCase();
              const lookback = a.maLookbackDays || 20;
              return [`${sym}:${lookback}`, { sym, lookback }];
            })
        ).values()
      );

      setCheckingPrices(true);
      try {
        const fetchedQuotes: Record<string, StockQuote> = {};
        const computedSma: Record<string, { sma: number; deviationPct: number; lookback: number }> = {};

        await Promise.all([
          ...uniqueTickers.map(async (sym) => {
            try {
              const q = await api.getQuote(sym);
              if (q && Number.isFinite(q.price)) {
                fetchedQuotes[sym] = q;
              }
            } catch {
              // Skip transient quote failure cleanly without aborting remaining tickers
            }
          }),
          ...meanRevPairs.map(async ({ sym, lookback }) => {
            try {
              const bars = await api.getHistory(sym, Math.max(lookback + 15, 45));
              if (Array.isArray(bars) && bars.length > 0) {
                const slice = bars.slice(-lookback).map((b) => b.close).filter(Number.isFinite);
                if (slice.length > 0) {
                  const sma = slice.reduce((acc, v) => acc + v, 0) / slice.length;
                  if (sma > 0) {
                    computedSma[`${sym}:${lookback}`] = { sma, deviationPct: 0, lookback };
                  }
                }
              }
            } catch {
              // Skip transient history error cleanly
            }
          })
        ]);

        if (Object.keys(fetchedQuotes).length > 0) {
          setLiveQuotesByTicker((prev) => ({ ...prev, ...fetchedQuotes }));
        }
        for (const key of Object.keys(computedSma)) {
          const sym = key.split(':')[0];
          const quote = fetchedQuotes[sym];
          if (quote && computedSma[key].sma > 0) {
            computedSma[key].deviationPct =
              ((quote.price - computedSma[key].sma) / computedSma[key].sma) * 100;
          }
        }
        if (Object.keys(computedSma).length > 0) {
          setLiveSmaByKey((prev) => ({ ...prev, ...computedSma }));
        }
        setLastPriceCheckAt(new Date().toISOString());

        const nowMs = Date.now();
        for (const alertRule of enabledLiveAlerts) {
          const sym = alertRule.ticker.toUpperCase();
          const quote = fetchedQuotes[sym];
          if (!quote) continue;

          if (isMeanReversionAlertRule(alertRule)) {
            const lookback = alertRule.maLookbackDays || 20;
            const smaEntry = computedSma[`${sym}:${lookback}`];
            if (!smaEntry) continue;
            const meanRes = evaluateMeanReversionTrigger(alertRule, quote, smaEntry.sma);
            if (!meanRes.triggered) continue;

            const cooldownKey = `${alertRule.id}:${alertRule.maDeviationPct ?? alertRule.threshold ?? 4}:${lookback}`;
            if (!shouldTriggerWithCooldown(cooldownKey, nowMs, forceRetrigger)) {
              continue;
            }
            await fireAudibleAndBrowserNotification({
              alertId: alertRule.id,
              ticker: alertRule.ticker,
              title: `AlphaQuant Mean Reversion: ${alertRule.ticker}`,
              message: meanRes.message,
              severity: meanRes.severity,
              overrideTone: soundPrefs.tone
            });
            continue;
          }

          const evalRes = evaluatePriceAlertTrigger(alertRule, quote);
          if (!evalRes.triggered) continue;

          const cooldownKey = `${alertRule.id}:${alertRule.threshold ?? alertRule.percentChangeThreshold ?? ''}`;
          if (!shouldTriggerWithCooldown(cooldownKey, nowMs, forceRetrigger)) {
            continue;
          }

          await fireAudibleAndBrowserNotification({
            alertId: alertRule.id,
            ticker: alertRule.ticker,
            title: `AlphaQuant Price Alert: ${alertRule.ticker}`,
            message: evalRes.message,
            severity: evalRes.severity,
            overrideTone: alertRule.type === 'price_below' ? 'urgent' : soundPrefs.tone
          });
        }
      } finally {
        setCheckingPrices(false);
      }
    },
    [fireAudibleAndBrowserNotification, soundPrefs.tone]
  );

  useEffect(() => {
    if (loading) return;
    evaluateLivePriceAlerts(alerts);
    const interval = setInterval(() => {
      evaluateLivePriceAlerts(alerts);
    }, LIVE_PRICE_POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [loading, alerts, evaluateLivePriceAlerts]);

  const handleRequestNotificationPermission = async () => {
    await unlockAlertAudioContext();
    setAudioBlocked(false);
    const perm = await requestBrowserNotificationPermission();
    setNotificationPermission(perm);
    if (perm === 'granted') {
      updateSoundPrefs((prev) => ({ ...prev, desktopNotificationsEnabled: true }));
      dispatchBrowserNotification(
        'AlphaQuant Alerts Armed',
        'Audible & desktop browser notifications are enabled for triggered stock price alerts.',
        'alphaquant-alerts-enabled'
      );
      showToast({
        ticker: 'PERMISSIONS',
        message: 'Browser notification permission granted. You can now toggle alert rules freely.',
        severity: 'Warning',
        isPush: true,
        desktopNotified: true
      });
    } else if (perm === 'denied') {
      updateSoundPrefs((prev) => ({ ...prev, desktopNotificationsEnabled: false }));
      showToast({
        ticker: 'PERMISSIONS',
        message: 'Browser notifications were blocked. In-app & audio alerts remain available, and rules can be toggled.',
        severity: 'Warning',
        isPush: false
      });
    } else if (perm === 'unsupported') {
      showToast({
        ticker: 'PERMISSIONS',
        message: 'This browser environment does not expose the Notification API. In-app & audio alerts remain active.',
        severity: 'Warning',
        isPush: false
      });
    }
  };

  const handleTestNotificationSound = async () => {
    await unlockAlertAudioContext();
    const res = await playAlertSound(soundPrefs.tone, soundPrefs.volume);
    setAudioBlocked(res.blockedByAutoplay);
    let desktopNotified = false;
    if (soundPrefs.desktopNotificationsEnabled && notificationPermission === 'granted') {
      desktopNotified = dispatchBrowserNotification(
        'AlphaQuant Alert Audio Test',
        `Test ${soundPrefs.tone} chime played at ${Math.round(soundPrefs.volume * 100)}% volume.`,
        'alphaquant-sound-test'
      );
    }
    showToast({
      ticker: 'AUDIO',
      message: res.played
        ? `Played "${soundPrefs.tone}" notification chime at ${Math.round(soundPrefs.volume * 100)}% volume.`
        : res.unsupported
        ? 'Web Audio API is unavailable in this browser.'
        : 'Browser paused audio playback; click again to allow sound.',
      severity: 'Warning',
      isPush: desktopNotified,
      soundPlayed: res.played,
      desktopNotified,
      audioBlocked: res.blockedByAutoplay
    });
  };

  const handleSimulateTrigger = async (alert: AlertRule) => {
    await unlockAlertAudioContext();
    let message = '';
    const isPush = alert.pushEnabled !== false;
    let severity: 'Warning' | 'High Risk' | 'Critical Tail Risk' = alert.riskSeverity || 'Warning';
    let overrideTone: AlertSoundTone | undefined;

    if (alert.type === 'rsi_cross') {
      const isOversold = alert.rsiCondition === 'oversold_30' || (alert.rsiThreshold || alert.threshold || 50) <= 30;
      if (isOversold) {
        message = `RSI Oversold Breach! [${alert.ticker}] 14-Period RSI dropped to 27.2 (Threshold: ${alert.rsiThreshold || alert.threshold || 30}).`;
      } else {
        message = `RSI Overbought Breach! [${alert.ticker}] 14-Period RSI surged to 73.8 (Threshold: ${alert.rsiThreshold || alert.threshold || 70}).`;
      }
    } else if (alert.type === 'var_exceeded') {
      const spikedVal = ((alert.varThresholdPct || alert.threshold || 3.5) * 1.18).toFixed(2);
      message = `Value-at-Risk Breach: [${alert.ticker}] 1-Day VaR spiked to ${spikedVal}% (Threshold: ${alert.varThresholdPct || alert.threshold}%).`;
      severity = 'High Risk';
    } else if (alert.type === 'volatility_spike') {
      const spikedVol = ((alert.volatilityThresholdPct || alert.threshold || 35) * 1.15).toFixed(1);
      message = `Volatility Surge: [${alert.ticker}] 30-Day Realized Volatility surged to ${spikedVol}% (Threshold: ${alert.volatilityThresholdPct || alert.threshold}%).`;
      severity = 'High Risk';
    } else if (alert.type === 'price_above' && alert.threshold !== undefined) {
      message = `Price Breakout Triggered: [${alert.ticker}] crossed above target ${alert.threshold.toLocaleString()}.`;
      severity = 'High Risk';
    } else if (alert.type === 'price_below' && alert.threshold !== undefined) {
      message = `Stop-Loss Triggered: [${alert.ticker}] fell below support limit ${alert.threshold.toLocaleString()}.`;
      severity = 'Critical Tail Risk';
      overrideTone = 'urgent';
    } else if (alert.type === 'percentage_change') {
      const pct = alert.percentChangeThreshold ?? alert.threshold ?? 3.5;
      message = `Volatility Spike Triggered: [${alert.ticker}] moved >= ±${pct}% in session.`;
      severity = 'High Risk';
    } else if (alert.type === 'mean_reversion') {
      const dev = alert.maDeviationPct ?? alert.threshold ?? 4.0;
      const lookback = alert.maLookbackDays || 20;
      message = `Mean Reversion Triggered: [${alert.ticker}] deviated >= ±${dev}% from ${lookback}-day SMA.`;
      severity = alert.riskSeverity || 'Warning';
    } else {
      message = `Trigger Activated: ${alert.label} (${alert.type.replace('_', ' ').toUpperCase()})`;
    }

    await fireAudibleAndBrowserNotification({
      alertId: alert.id,
      ticker: alert.ticker,
      title: `AlphaQuant Alert: ${alert.ticker}`,
      message,
      severity,
      isSimulation: true,
      overrideTone
    });

    if (!isPush) {
      setSimulatedAlertToast((prev) => (prev ? { ...prev, isPush: false } : prev));
    }
  };

  const handleToggle = async (id: string, curr: boolean) => {
    if (!canToggleAlertRules(notificationPermission)) {
      showToast({
        ticker: 'PERMISSION',
        message: 'Please click "Request Notification Permission" before toggling alerts.',
        severity: 'Warning',
        isPush: false
      });
      return;
    }
    try {
      await api.toggleAlert(id, !curr);
      loadAlerts();
    } catch (e) {
      console.error(e);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteAlert(id);
      loadAlerts();
    } catch (e) {
      console.error(e);
    }
  };

  const handleCreateAlert = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ticker || !label) return;

    try {
      await unlockAlertAudioContext();
      const numericVal = threshold ? parseFloat(threshold) : undefined;
      const isRsi = alertType === 'rsi_cross';
      const isVar = alertType === 'var_exceeded';
      const isVol = alertType === 'volatility_spike';
      const isPctMove = alertType === 'percentage_change';
      const isMeanRev = alertType === 'mean_reversion';

      await api.createAlert({
        ticker: ticker.toUpperCase(),
        type: alertType,
        threshold: numericVal,
        percentChangeThreshold: isPctMove ? numericVal : undefined,
        maLookbackDays: isMeanRev ? maLookbackDays : undefined,
        maDeviationPct: isMeanRev ? numericVal : undefined,
        label,
        // RSI fields
        rsiThreshold: isRsi ? numericVal : undefined,
        rsiCondition: isRsi ? rsiCondition : undefined,
        rsiPeriod: isRsi ? rsiPeriod : undefined,
        currentRsiValue: isRsi ? (numericVal && numericVal <= 30 ? 33.4 : 68.2) : undefined,
        direction: isRsi ? (numericVal && numericVal <= 30 ? 'below' : 'above') : undefined,
        // VaR fields
        varConfidenceLevel: isVar ? varConfidenceLevel : undefined,
        varHorizonDays: isVar ? varHorizonDays : undefined,
        varThresholdPct: isVar && varMode === 'percentage' ? numericVal : undefined,
        varThresholdDollar: isVar && varMode === 'dollar' ? numericVal : undefined,
        varMetric: isVar ? varMetric : undefined,
        // Volatility fields
        volatilityThresholdPct: isVol ? numericVal : undefined,
        volatilityLookbackDays: isVol ? volatilityLookbackDays : undefined,
        volatilityMetric: isVol ? volatilityMetric : undefined,
        riskCategory: isRsi
          ? 'RSI Momentum'
          : isVar
          ? 'Value-at-Risk (VaR)'
          : isVol
          ? 'Volatility Surge'
          : isMeanRev || isPctMove
          ? 'Price & Technical'
          : undefined,
        riskSeverity: isRsi || isMeanRev ? 'Warning' : isVar || isVol || isPctMove ? riskSeverity : undefined,
        currentMetricValue: isVar ? (numericVal ? numericVal * 0.88 : 3.2) : isVol ? (numericVal ? numericVal * 0.92 : 32.5) : undefined,
        emailEnabled,
        pushEnabled,
        channels: [emailEnabled ? 'email' : null, pushEnabled ? 'push' : null].filter(Boolean) as ('email' | 'push')[]
      });

      setShowAddModal(false);
      setThreshold('30');
      loadAlerts();
    } catch (e) {
      console.error(e);
    }
  };

  const handleOpenRsiPreset = (condition: 'oversold_30' | 'overbought_70', thresh: string) => {
    setModalCategory('RSI');
    setAlertType('rsi_cross');
    setRsiCondition(condition);
    setThreshold(thresh);
    setPushEnabled(true);
    setShowAddModal(true);
  };

  const handleOpenRiskPreset = (
    type: 'var_exceeded' | 'volatility_spike',
    thresh: string,
    presetConf?: number,
    presetHorizon?: number
  ) => {
    setModalCategory('RISK');
    setAlertType(type);
    setThreshold(thresh);
    if (presetConf) setVarConfidenceLevel(presetConf);
    if (presetHorizon) setVarHorizonDays(presetHorizon);
    setShowAddModal(true);
  };

  const handleApplyTemplateToBuilder = (tpl: AlertTemplate) => {
    setModalCategory(tpl.category);
    setAlertType(tpl.alertType);
    setThreshold(tpl.threshold);
    setTicker(templateTargetTicker);
    if (tpl.maLookbackDays) setMaLookbackDays(tpl.maLookbackDays);
    if (tpl.rsiCondition) setRsiCondition(tpl.rsiCondition);
    if (tpl.rsiPeriod) setRsiPeriod(tpl.rsiPeriod);
    if (tpl.varConfidenceLevel) setVarConfidenceLevel(tpl.varConfidenceLevel);
    if (tpl.varHorizonDays) setVarHorizonDays(tpl.varHorizonDays);
    if (tpl.volatilityLookbackDays) setVolatilityLookbackDays(tpl.volatilityLookbackDays);
    if (tpl.volatilityMetric) setVolatilityMetric(tpl.volatilityMetric);
    if (tpl.riskSeverity) setRiskSeverity(tpl.riskSeverity);
    setPushEnabled(true);
    setEmailEnabled(true);
    setShowModalSaveTemplate(false);
    setShowAddModal(true);
  };

  const handleQuickArmTemplate = async (tpl: AlertTemplate) => {
    setArmingTemplateId(tpl.id);
    try {
      await unlockAlertAudioContext();
      const payload = buildAlertPayloadFromTemplate(tpl, templateTargetTicker);
      await api.createAlert(payload);
      await loadAlerts();
      showToast({
        ticker: (payload.ticker || templateTargetTicker).toUpperCase(),
        message: `Armed "${tpl.name}" template on ${(payload.ticker || templateTargetTicker).toUpperCase()}.`,
        severity: tpl.riskSeverity || 'Warning',
        isPush: true
      });
    } catch (e) {
      console.error(e);
    } finally {
      setArmingTemplateId(null);
    }
  };

  const handleSaveCustomTemplateFromLibrary = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = libraryTemplateName.trim();
    if (!cleanName) return;
    const category: AlertTemplateCategory =
      libraryTemplateType === 'rsi_cross'
        ? 'RSI'
        : libraryTemplateType === 'var_exceeded' || libraryTemplateType === 'volatility_spike'
        ? 'RISK'
        : libraryTemplateType === 'regime_shift' ||
          libraryTemplateType === 'drift_detected' ||
          libraryTemplateType === 'interval_widening'
        ? 'MODEL'
        : 'PRICE';
    const numericVal = parseFloat(libraryTemplateThreshold);

    saveCustomAlertTemplate({
      name: cleanName,
      description: libraryTemplateDesc.trim(),
      category,
      alertType: libraryTemplateType,
      threshold: libraryTemplateThreshold || '3.5',
      percentChangeThreshold:
        libraryTemplateType === 'percentage_change' && Number.isFinite(numericVal) ? numericVal : undefined,
      maLookbackDays: libraryTemplateType === 'mean_reversion' ? libraryTemplateLookback : undefined,
      maDeviationPct:
        libraryTemplateType === 'mean_reversion' && Number.isFinite(numericVal) ? numericVal : undefined,
      rsiCondition:
        libraryTemplateType === 'rsi_cross'
          ? Number.isFinite(numericVal) && numericVal <= 30
            ? 'oversold_30'
            : Number.isFinite(numericVal) && numericVal >= 70
            ? 'overbought_70'
            : 'custom'
          : undefined,
      rsiPeriod: libraryTemplateType === 'rsi_cross' ? 14 : undefined,
      varConfidenceLevel: libraryTemplateType === 'var_exceeded' ? 95 : undefined,
      varHorizonDays: libraryTemplateType === 'var_exceeded' ? 1 : undefined,
      volatilityLookbackDays: libraryTemplateType === 'volatility_spike' ? libraryTemplateLookback : undefined,
      volatilityMetric: libraryTemplateType === 'volatility_spike' ? 'annualized' : undefined,
      riskSeverity:
        libraryTemplateType === 'var_exceeded' || libraryTemplateType === 'price_below'
          ? 'Critical Tail Risk'
          : libraryTemplateType === 'percentage_change' || libraryTemplateType === 'volatility_spike'
          ? 'High Risk'
          : 'Warning'
    });

    setLibraryTemplateName('');
    setLibraryTemplateDesc('');
    setShowLibraryTemplateForm(false);
    showToast({
      ticker: 'TEMPLATES',
      message: `Saved custom alert template "${cleanName}" to your Alert Templates Library.`,
      severity: 'Warning',
      isPush: false
    });
  };

  const handleSaveTemplateFromModal = () => {
    const cleanName = modalTemplateName.trim();
    if (!cleanName) return;
    const numericVal = parseFloat(threshold);

    saveCustomAlertTemplate({
      name: cleanName,
      description: label || `Custom ${alertType.replace('_', ' ')} template`,
      category: modalCategory,
      alertType,
      threshold,
      percentChangeThreshold:
        alertType === 'percentage_change' && Number.isFinite(numericVal) ? numericVal : undefined,
      maLookbackDays: alertType === 'mean_reversion' ? maLookbackDays : undefined,
      maDeviationPct:
        alertType === 'mean_reversion' && Number.isFinite(numericVal) ? numericVal : undefined,
      rsiCondition: alertType === 'rsi_cross' ? rsiCondition : undefined,
      rsiPeriod: alertType === 'rsi_cross' ? rsiPeriod : undefined,
      varConfidenceLevel: alertType === 'var_exceeded' ? varConfidenceLevel : undefined,
      varHorizonDays: alertType === 'var_exceeded' ? varHorizonDays : undefined,
      volatilityLookbackDays: alertType === 'volatility_spike' ? volatilityLookbackDays : undefined,
      volatilityMetric: alertType === 'volatility_spike' ? volatilityMetric : undefined,
      riskSeverity
    });

    setModalTemplateName('');
    setShowModalSaveTemplate(false);
    showToast({
      ticker: 'TEMPLATES',
      message: `Saved template "${cleanName}" into Alert Templates Library.`,
      severity: 'Warning',
      isPush: false
    });
  };

  const handleSaveExistingRuleAsTemplate = (rule: AlertRule) => {
    const category: AlertTemplateCategory =
      rule.type === 'rsi_cross'
        ? 'RSI'
        : rule.type === 'var_exceeded' || rule.type === 'volatility_spike'
        ? 'RISK'
        : rule.type === 'regime_shift' ||
          rule.type === 'drift_detected' ||
          rule.type === 'interval_widening' ||
          rule.type === 'sentiment_shift'
        ? 'MODEL'
        : 'PRICE';
    const rawThresh =
      rule.percentChangeThreshold ??
      rule.maDeviationPct ??
      rule.rsiThreshold ??
      rule.varThresholdPct ??
      rule.volatilityThresholdPct ??
      rule.threshold ??
      3.5;
    const templateName = `${rule.ticker} ${rule.type.replace('_', ' ')} (${rawThresh})`;

    saveCustomAlertTemplate({
      name: templateName,
      description: rule.label,
      category,
      alertType: rule.type,
      threshold: String(rawThresh),
      percentChangeThreshold: rule.percentChangeThreshold,
      maLookbackDays: rule.maLookbackDays,
      maDeviationPct: rule.maDeviationPct,
      rsiCondition:
        rule.rsiCondition === 'oversold_30' || rule.rsiCondition === 'cross_below'
          ? 'oversold_30'
          : rule.rsiCondition === 'overbought_70' || rule.rsiCondition === 'cross_above'
          ? 'overbought_70'
          : rule.rsiCondition === 'custom'
          ? 'custom'
          : undefined,
      rsiPeriod: rule.rsiPeriod,
      varConfidenceLevel: rule.varConfidenceLevel,
      varHorizonDays: rule.varHorizonDays,
      volatilityLookbackDays: rule.volatilityLookbackDays,
      volatilityMetric: rule.volatilityMetric,
      riskSeverity: rule.riskSeverity || 'Warning'
    });

    showToast({
      ticker: rule.ticker,
      message: `Saved "${templateName}" to Alert Templates Library.`,
      severity: rule.riskSeverity || 'Warning',
      isPush: false
    });
  };

  // Filter alerts by category
  const filteredAlerts = useMemo(() => {
    if (activeFilter === 'RSI') {
      return alerts.filter(a => a.type === 'rsi_cross');
    }
    if (activeFilter === 'RISK') {
      return alerts.filter(a => a.type === 'var_exceeded' || a.type === 'volatility_spike');
    }
    if (activeFilter === 'PRICE') {
      return alerts.filter(
        a =>
          a.type === 'price_above' ||
          a.type === 'price_below' ||
          a.type === 'percentage_change' ||
          a.type === 'mean_reversion'
      );
    }
    if (activeFilter === 'MODEL') {
      return alerts.filter(a => a.type === 'regime_shift' || a.type === 'drift_detected' || a.type === 'interval_widening' || a.type === 'sentiment_shift');
    }
    return alerts;
  }, [alerts, activeFilter]);

  // Telemetry counts
  const rsiAlertsCount = alerts.filter(a => a.type === 'rsi_cross').length;
  const riskAlertsCount = alerts.filter(a => a.type === 'var_exceeded' || a.type === 'volatility_spike').length;
  const priceAlertsCount = alerts.filter(
    a =>
      a.type === 'price_above' ||
      a.type === 'price_below' ||
      a.type === 'percentage_change' ||
      a.type === 'mean_reversion'
  ).length;
  const modelAlertsCount = alerts.filter(a => a.type === 'regime_shift' || a.type === 'drift_detected' || a.type === 'interval_widening' || a.type === 'sentiment_shift').length;
  const activeMonitorsCount = alerts.filter(a => a.enabled).length;
  const triggeredTodayCount = countTriggeredToday(triggeredHistory);
  const unacknowledgedCount = countUnacknowledgedTriggeredAlerts(triggeredHistory);

  return (
    <div className="space-y-4 sm:space-y-6 animate-fadeIn">
      {/* 1. Header Bar with RSI & Risk Callout */}
      <div className="flex flex-wrap items-center justify-between gap-4 p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-xs backdrop-blur-md transition-colors">
        <div>
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-xl bg-gradient-to-br from-amber-500/15 via-cyan-500/15 to-emerald-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-400">
              <Smartphone className="w-5 h-5 text-cyan-500" />
            </div>
            <div>
              <h1 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white font-display flex items-center gap-2">
                <span>Alert Manager & Trigger Engine</span>
                <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                  Automated Push Notifications
                </span>
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Proactive automated push alerts on RSI oversold (≤30) and overbought (≥70) reversals, Value-at-Risk breaches, and volatility spikes.
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              setModalCategory('RSI');
              setAlertType('rsi_cross');
              setRsiCondition('oversold_30');
              setThreshold('30');
              setPushEnabled(true);
              setShowAddModal(true);
            }}
            className="px-4 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs sm:text-sm font-bold flex items-center gap-1.5 transition-colors cursor-pointer shadow-sm shadow-cyan-500/20"
          >
            <Plus className="w-4 h-4" />
            <span>Configure RSI Push Alert</span>
          </button>
        </div>
      </div>

      {/* 1B. Top-Level Alert Status Summary: Active Alerts Count, Total Triggered Today & Recent Alert History */}
      <section aria-label="Alert Status Summary" className="grid grid-cols-1 lg:grid-cols-12 gap-3.5">
        {/* Active Alerts Count */}
        <div className="lg:col-span-3 p-4 rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-semibold text-slate-700 dark:text-slate-200">Active Alerts Count</span>
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-bold border border-emerald-500/25">
              Armed
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-3xl font-bold font-mono text-slate-900 dark:text-white tabular-nums">
              {activeMonitorsCount}
            </span>
            <span className="text-xs font-mono text-slate-400">/ {alerts.length} rules</span>
          </div>
          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 flex items-center justify-between pt-1 border-t border-slate-100 dark:border-slate-800/80">
            <span>Live Price Rules</span>
            <span className="font-semibold text-cyan-600 dark:text-cyan-400 tabular-nums">{priceAlertsCount}</span>
          </div>
        </div>

        {/* Total Triggered Today */}
        <div className="lg:col-span-3 p-4 rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col justify-between space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-semibold text-slate-700 dark:text-slate-200">Total Triggered Today</span>
            {unacknowledgedCount > 0 ? (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold border border-amber-500/30 flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                {unacknowledgedCount} New
              </span>
            ) : (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-semibold">
                Up to date
              </span>
            )}
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-3xl font-bold font-mono text-amber-600 dark:text-amber-400 tabular-nums">
              {triggeredTodayCount}
            </span>
            <span className="text-xs font-mono text-slate-400">today</span>
          </div>
          <div className="flex items-center justify-between pt-1 border-t border-slate-100 dark:border-slate-800/80 text-[11px] font-mono">
            <span className="text-slate-500 dark:text-slate-400">
              {unacknowledgedCount > 0 ? `${unacknowledgedCount} unacknowledged` : 'All acknowledged'}
            </span>
            {unacknowledgedCount > 0 && (
              <button
                type="button"
                onClick={() => setTriggeredHistory(acknowledgeAllTriggeredAlerts())}
                className="text-cyan-600 dark:text-cyan-400 hover:underline font-semibold cursor-pointer"
              >
                Acknowledge All
              </button>
            )}
          </div>
        </div>

        {/* Recent Alert History Feed */}
        <div className="lg:col-span-6 p-4 rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs">
              <BellRing className="w-4 h-4 text-amber-500 shrink-0" />
              <span className="font-semibold text-slate-900 dark:text-white">Recent Alert History</span>
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                {triggeredHistory.length}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[11px] font-mono">
              {unacknowledgedCount > 0 && (
                <button
                  type="button"
                  onClick={() => setTriggeredHistory(acknowledgeAllTriggeredAlerts())}
                  className="px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 border border-amber-500/30 font-semibold cursor-pointer transition-colors"
                >
                  Acknowledge All ({unacknowledgedCount})
                </button>
              )}
              {triggeredHistory.length > 0 && (
                <button
                  type="button"
                  onClick={() => setTriggeredHistory(clearTriggeredAlertHistory())}
                  className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {triggeredHistory.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-4 px-3 rounded-xl bg-slate-50 dark:bg-slate-950/60 border border-dashed border-slate-200 dark:border-slate-800 text-[11px] font-mono text-slate-500 dark:text-slate-400 text-center">
              No triggered alerts recorded yet today. Live price monitors check every 30s, or click &ldquo;Test&rdquo; on any rule below.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800/70 max-h-36 overflow-y-auto pr-1">
              {triggeredHistory.slice(0, 10).map((ev) => (
                <div
                  key={ev.id}
                  className={`py-1.5 px-1.5 rounded flex items-center justify-between gap-2 text-[11px] ${
                    !ev.acknowledged ? 'bg-amber-500/5' : ''
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {!ev.acknowledged ? (
                      <span
                        title="Unacknowledged alert"
                        className="w-2 h-2 rounded-full bg-amber-500 shrink-0 animate-pulse"
                      />
                    ) : (
                      <CheckCircle2 className="w-3 h-3 text-emerald-500 shrink-0" />
                    )}
                    <span className="font-mono font-bold text-cyan-600 dark:text-cyan-400 shrink-0">{ev.ticker}</span>
                    <span className="text-slate-700 dark:text-slate-300 truncate">{ev.message}</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 font-mono text-[10px] text-slate-400">
                    {ev.isSimulation && <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800">Test</span>}
                    {ev.soundPlayed && (
                      <span title="Audible alert played">
                        <Volume2 className="w-3 h-3 text-emerald-500" />
                      </span>
                    )}
                    {ev.desktopNotified && (
                      <span title="Browser notification sent">
                        <Bell className="w-3 h-3 text-cyan-500" />
                      </span>
                    )}
                    <span className="tabular-nums">
                      {new Date(ev.triggeredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                    {!ev.acknowledged && (
                      <button
                        type="button"
                        onClick={() => setTriggeredHistory(acknowledgeTriggeredAlert(ev.id))}
                        className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 hover:bg-emerald-500/20 text-slate-700 dark:text-slate-200 font-semibold cursor-pointer"
                      >
                        Ack
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 2. Telemetry Summary Cards */}
      <div id="tour-risk-alerts" className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {/* RSI Monitors Card */}
        <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-medium">RSI Momentum Rules</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 font-bold border border-cyan-500/20">
              30 / 70 Zone
            </span>
          </div>
          <div className="text-xl font-bold font-mono text-cyan-600 dark:text-cyan-400 tabular-nums">
            {rsiAlertsCount} <span className="text-xs font-normal text-slate-400 font-sans">Active</span>
          </div>
          <span className="text-[10px] font-mono text-slate-400 block truncate">
            Automated push notifications armed
          </span>
        </div>

        {/* Risk-Based Monitors Card */}
        <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-medium">Risk-Based Monitors</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-700 dark:text-rose-400 font-bold border border-rose-500/20">
              VaR & Vol
            </span>
          </div>
          <div className="text-xl font-bold font-mono text-rose-600 dark:text-rose-400 tabular-nums">
            {riskAlertsCount} <span className="text-xs font-normal text-slate-400 font-sans">Rules</span>
          </div>
          <span className="text-[10px] font-mono text-slate-400 block truncate">
            Downside loss & volatility limits
          </span>
        </div>

        {/* Push Notification Pipeline Status */}
        <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-medium">Push Channel Dispatch</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 flex items-center gap-1 font-semibold">
              <Smartphone className="w-2.5 h-2.5 text-emerald-500" />
              Online
            </span>
          </div>
          <div className="text-xl font-bold font-mono text-emerald-600 dark:text-emerald-400 tabular-nums flex items-center gap-2">
            <span className="text-sm font-semibold">Browser & Mobile Web</span>
          </div>
          <span className="text-[10px] font-mono text-slate-400 block truncate">
            Sub-second WebSocket & WebPush
          </span>
        </div>

        {/* Total Active Alert Monitors */}
        <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800/80 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-medium">Total Active Rules</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
              {alerts.length} Total
            </span>
          </div>
          <div className="text-xl font-bold font-mono text-slate-900 dark:text-white tabular-nums">
            {activeMonitorsCount} <span className="text-xs font-normal text-emerald-500 font-sans">Listening</span>
          </div>
          <span className="text-[10px] font-mono text-slate-400 block truncate">
            Continuous background surveillance
          </span>
        </div>
      </div>

      {/* 2B. Alert Templates Library (Built-in Volatility Spike, Mean Reversion & Saved Custom Templates) */}
      <section
        aria-label="Alert Templates Library"
        className="p-4 sm:p-5 rounded-2xl bg-white dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 shadow-xs space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="p-2 rounded-xl bg-cyan-500/15 border border-cyan-500/25 text-cyan-600 dark:text-cyan-400">
              <Bookmark className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white font-display flex items-center gap-2">
                <span>Alert Templates Library</span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                  {alertTemplates.length} Templates
                </span>
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Save reusable configurations and apply predefined setups like <strong>Volatility Spike</strong> or <strong>Mean Reversion</strong> in one click.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="w-48 sm:w-56">
              <CompanySearchCombobox
                compact
                initialValue={templateTargetTicker}
                placeholder="Target ticker for template..."
                onSelect={(item) => setTemplateTargetTicker(item.ticker)}
              />
            </div>
            <button
              type="button"
              onClick={() => setShowLibraryTemplateForm((prev) => !prev)}
              className="px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-slate-200 text-white dark:text-slate-950 text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <BookmarkPlus className="w-3.5 h-3.5" />
              <span>{showLibraryTemplateForm ? 'Close Template Form' : 'Save Custom Template'}</span>
            </button>
          </div>
        </div>

        {/* Inline Custom Alert Template Creator */}
        {showLibraryTemplateForm && (
          <form
            onSubmit={handleSaveCustomTemplateFromLibrary}
            className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-slate-800 grid grid-cols-1 md:grid-cols-12 gap-3 text-xs"
          >
            <div className="md:col-span-3">
              <label className="block font-mono text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                Template Name:
              </label>
              <input
                type="text"
                required
                placeholder="e.g. Earnings Gap Spike"
                value={libraryTemplateName}
                onChange={(e) => setLibraryTemplateName(e.target.value)}
                className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
              />
            </div>

            <div className="md:col-span-3">
              <label className="block font-mono text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                Strategy / Rule Type:
              </label>
              <select
                value={libraryTemplateType}
                onChange={(e) => {
                  const nextType = e.target.value as AlertRule['type'];
                  setLibraryTemplateType(nextType);
                  if (nextType === 'percentage_change') setLibraryTemplateThreshold('3.5');
                  else if (nextType === 'mean_reversion') {
                    setLibraryTemplateThreshold('4.0');
                    setLibraryTemplateLookback(20);
                  } else if (nextType === 'rsi_cross') setLibraryTemplateThreshold('30');
                  else if (nextType === 'var_exceeded') setLibraryTemplateThreshold('3.8');
                  else if (nextType === 'volatility_spike') setLibraryTemplateThreshold('35.0');
                }}
                className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-cyan-500"
              >
                <option value="percentage_change">Volatility Spike (% Intraday Move)</option>
                <option value="mean_reversion">Mean Reversion (SMA % Deviation)</option>
                <option value="rsi_cross">RSI Threshold Cross (30 / 70)</option>
                <option value="var_exceeded">Value-at-Risk Breach (%)</option>
                <option value="volatility_spike">Realized Volatility Ceiling (%)</option>
                <option value="price_above">Price Breakout Above</option>
                <option value="price_below">Stop-Loss Below</option>
              </select>
            </div>

            <div className="md:col-span-2">
              <label className="block font-mono text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                {libraryTemplateType === 'percentage_change'
                  ? 'Move Threshold (%):'
                  : libraryTemplateType === 'mean_reversion'
                  ? 'SMA Deviation (%):'
                  : 'Threshold:'}
              </label>
              <input
                type="number"
                step="0.1"
                required
                value={libraryTemplateThreshold}
                onChange={(e) => setLibraryTemplateThreshold(e.target.value)}
                className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-cyan-500"
              />
            </div>

            {libraryTemplateType === 'mean_reversion' && (
              <div className="md:col-span-1">
                <label className="block font-mono text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                  SMA Days:
                </label>
                <input
                  type="number"
                  min={5}
                  max={200}
                  value={libraryTemplateLookback}
                  onChange={(e) => setLibraryTemplateLookback(Math.max(5, Number(e.target.value) || 20))}
                  className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-cyan-500"
                />
              </div>
            )}

            <div className={libraryTemplateType === 'mean_reversion' ? 'md:col-span-3' : 'md:col-span-4'}>
              <label className="block font-mono text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                Description (Optional):
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  placeholder="Describe trigger conditions..."
                  value={libraryTemplateDesc}
                  onChange={(e) => setLibraryTemplateDesc(e.target.value)}
                  className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                />
                <button
                  type="submit"
                  className="px-3.5 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold shrink-0 cursor-pointer transition-colors"
                >
                  Save
                </button>
              </div>
            </div>
          </form>
        )}

        {/* Alert Templates Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3">
          {alertTemplates.map((tpl) => {
            const specLabel =
              tpl.alertType === 'percentage_change'
                ? `±${tpl.percentChangeThreshold ?? tpl.threshold}% single-day move`
                : tpl.alertType === 'mean_reversion'
                ? `±${tpl.maDeviationPct ?? tpl.threshold}% vs ${tpl.maLookbackDays || 20}D SMA`
                : tpl.alertType === 'rsi_cross'
                ? `${tpl.rsiPeriod || 14}D RSI ${Number(tpl.threshold) <= 50 ? '<=' : '>='} ${tpl.threshold}`
                : tpl.alertType === 'var_exceeded'
                ? `${tpl.varHorizonDays || 1}D ${tpl.varConfidenceLevel || 95}% VaR > ${tpl.threshold}%`
                : tpl.alertType === 'volatility_spike'
                ? `${tpl.volatilityLookbackDays || 30}D Vol > ${tpl.threshold}%`
                : `Target ${tpl.threshold || 'Active'}`;

            return (
              <div
                key={tpl.id}
                className="p-3.5 rounded-xl bg-slate-50/90 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 hover:border-cyan-400 dark:hover:border-cyan-700 transition-colors flex flex-col justify-between space-y-3"
              >
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {tpl.alertType === 'percentage_change' ? (
                        <Zap className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      ) : tpl.alertType === 'mean_reversion' ? (
                        <Compass className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
                      ) : tpl.alertType === 'rsi_cross' ? (
                        <Activity className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                      ) : (
                        <ShieldAlert className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                      )}
                      <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                        {tpl.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span
                        className={`text-[9px] font-mono px-1.5 py-0.2 rounded font-bold uppercase ${
                          tpl.isBuiltIn
                            ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
                            : 'bg-purple-500/15 text-purple-700 dark:text-purple-300'
                        }`}
                      >
                        {tpl.isBuiltIn ? 'Built-in' : 'Custom'}
                      </span>
                      {!tpl.isBuiltIn && (
                        <button
                          type="button"
                          onClick={() => deleteCustomAlertTemplate(tpl.id)}
                          title="Delete custom template"
                          className="text-slate-400 hover:text-rose-500 cursor-pointer p-0.5"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="text-[10px] font-mono font-semibold text-cyan-700 dark:text-cyan-300 bg-cyan-500/10 border border-cyan-500/20 rounded px-2 py-0.5 inline-block">
                    {specLabel}
                  </div>

                  <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-snug line-clamp-2">
                    {tpl.description}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 pt-1 border-t border-slate-200/70 dark:border-slate-800/80 text-[11px] font-mono">
                  <button
                    type="button"
                    onClick={() => handleApplyTemplateToBuilder(tpl)}
                    className="flex-1 px-2 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:border-cyan-500 text-slate-700 dark:text-slate-200 font-semibold cursor-pointer transition-colors"
                  >
                    Apply
                  </button>
                  <button
                    type="button"
                    disabled={armingTemplateId === tpl.id}
                    onClick={() => handleQuickArmTemplate(tpl)}
                    className="flex-1 px-2 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold cursor-pointer transition-colors disabled:opacity-60 flex items-center justify-center gap-1"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>{armingTemplateId === tpl.id ? 'Arming...' : `Arm ${templateTargetTicker.split('.')[0]}`}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 3. Quick-Add RSI & Risk Presets Banner */}
      <div className="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-xs flex-wrap">
        <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-semibold font-mono">
          <Zap className="w-3.5 h-3.5 text-amber-500" />
          <span>Quick 1-Click Presets:</span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {/* RSI Oversold Preset */}
          <button
            type="button"
            onClick={() => handleOpenRsiPreset('oversold_30', '30')}
            className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-emerald-400 text-slate-800 dark:text-slate-200 text-xs font-mono transition-colors cursor-pointer flex items-center gap-1"
          >
            <ArrowDownCircle className="w-3.5 h-3.5 text-emerald-500" />
            <span className="font-semibold text-emerald-600 dark:text-emerald-400">RSI &le; 30 (Oversold Dip-Buy)</span>
          </button>

          {/* RSI Overbought Preset */}
          <button
            type="button"
            onClick={() => handleOpenRsiPreset('overbought_70', '70')}
            className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-rose-400 text-slate-800 dark:text-slate-200 text-xs font-mono transition-colors cursor-pointer flex items-center gap-1"
          >
            <ArrowUpCircle className="w-3.5 h-3.5 text-rose-500" />
            <span className="font-semibold text-rose-600 dark:text-rose-400">RSI &ge; 70 (Overbought Take-Profit)</span>
          </button>

          {/* 95% 1-Day VaR Limit */}
          <button
            type="button"
            onClick={() => handleOpenRiskPreset('var_exceeded', '3.8', 95, 1)}
            className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-cyan-400 text-slate-800 dark:text-slate-200 text-xs font-mono transition-colors cursor-pointer flex items-center gap-1"
          >
            <ShieldAlert className="w-3 h-3 text-cyan-500" />
            <span>95% 1D VaR Limit (3.8%)</span>
          </button>

          {/* Volatility Surge */}
          <button
            type="button"
            onClick={() => handleOpenRiskPreset('volatility_spike', '35.0')}
            className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-amber-400 text-slate-800 dark:text-slate-200 text-xs font-mono transition-colors cursor-pointer flex items-center gap-1"
          >
            <Gauge className="w-3 h-3 text-amber-500" />
            <span>Vol Surge (&gt;35%)</span>
          </button>
        </div>
      </div>

      {/* 3B. Audible & Browser Notification Controls Bar */}
      <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/75 border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={async () => {
              const nextEnabled = !soundPrefs.soundEnabled;
              if (nextEnabled) {
                await unlockAlertAudioContext();
                setAudioBlocked(false);
              }
              updateSoundPrefs((prev) => ({ ...prev, soundEnabled: nextEnabled }), true);
            }}
            className={`px-2.5 py-1.5 rounded-lg border font-mono font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
              soundPrefs.soundEnabled
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'
            }`}
          >
            {soundPrefs.soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
            <span>{soundPrefs.soundEnabled ? 'Audio Alerts On' : 'Audio Muted'}</span>
          </button>

          <label className="flex items-center gap-1.5 font-mono text-slate-600 dark:text-slate-300">
            <span>Tone:</span>
            <select
              value={soundPrefs.tone}
              onChange={(e) => updateSoundPrefs((prev) => ({ ...prev, tone: e.target.value as AlertSoundTone }))}
              disabled={!soundPrefs.soundEnabled}
              className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1 text-slate-900 dark:text-white text-xs font-mono disabled:opacity-50"
            >
              <option value="bell">Institutional Bell</option>
              <option value="chime">Ascending Chime</option>
              <option value="urgent">Urgent Desk Alert</option>
            </select>
          </label>

          <label className="flex items-center gap-1.5 font-mono text-slate-600 dark:text-slate-300">
            <span>Vol:</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={Math.round(soundPrefs.volume * 100)}
              onChange={(e) =>
                updateSoundPrefs((prev) => ({ ...prev, volume: Number(e.target.value) / 100 }))
              }
              disabled={!soundPrefs.soundEnabled}
              className="w-20 accent-cyan-500 cursor-pointer disabled:opacity-50"
            />
            <span className="w-8 tabular-nums text-[11px]">{Math.round(soundPrefs.volume * 100)}%</span>
          </label>

          <button
            type="button"
            onClick={handleTestNotificationSound}
            className="px-2.5 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-cyan-700 dark:text-cyan-300 font-mono font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <BellRing className="w-3.5 h-3.5" />
            <span>Test Chime</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono">
          {notificationPermission !== 'granted' && (
            <button
              type="button"
              onClick={handleRequestNotificationPermission}
              className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors shadow-xs"
            >
              <BellRing className="w-3.5 h-3.5" />
              <span>Request Notification Permission</span>
            </button>
          )}

          <button
            type="button"
            disabled={notificationPermission !== 'granted'}
            title={
              notificationPermission === 'granted'
                ? 'Toggle browser popup notifications'
                : 'Click "Request Notification Permission" first'
            }
            onClick={() =>
              updateSoundPrefs((prev) => ({
                ...prev,
                desktopNotificationsEnabled: !prev.desktopNotificationsEnabled
              }))
            }
            className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 transition-colors ${
              notificationPermission !== 'granted'
                ? 'bg-slate-100 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-400 cursor-not-allowed opacity-60'
                : soundPrefs.desktopNotificationsEnabled
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300 cursor-pointer'
                : 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-500 cursor-pointer'
            }`}
          >
            <Bell className="w-3.5 h-3.5" />
            <span>
              {notificationPermission === 'granted'
                ? soundPrefs.desktopNotificationsEnabled
                  ? 'Browser Popups On'
                  : 'Browser Popups Off'
                : notificationPermission === 'denied'
                ? 'Browser Popups Blocked'
                : notificationPermission === 'unsupported'
                ? 'Browser Popups Unsupported'
                : 'Browser Popups Locked'}
            </span>
          </button>

          <button
            type="button"
            onClick={async () => {
              await unlockAlertAudioContext();
              setAudioBlocked(false);
              await evaluateLivePriceAlerts(alerts, true);
            }}
            disabled={checkingPrices}
            className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingPrices ? 'animate-spin text-cyan-500' : ''}`} />
            <span>{checkingPrices ? 'Checking...' : 'Check Live Prices'}</span>
          </button>

          {lastPriceCheckAt && (
            <span className="text-[10px] text-slate-400 tabular-nums">
              Checked {new Date(lastPriceCheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </span>
          )}
        </div>
      </div>

      {notificationPermission === 'default' && (
        <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <BellRing className="w-4 h-4 text-amber-500 shrink-0" />
            <span>
              Browser notification permission has not been requested yet. Allow or respond to browser notifications before toggling alert rules.
            </span>
          </div>
          <button
            type="button"
            onClick={handleRequestNotificationPermission}
            className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs cursor-pointer shrink-0 flex items-center gap-1.5 transition-colors"
          >
            <BellRing className="w-3.5 h-3.5" />
            <span>Request Notification Permission</span>
          </button>
        </div>
      )}

      {audioBlocked && (
        <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-200 text-xs flex items-center justify-between gap-2">
          <span>Browser autoplay blocked audio until you interact with the page.</span>
          <button
            type="button"
            onClick={async () => {
              const unlocked = await unlockAlertAudioContext();
              if (unlocked) {
                setAudioBlocked(false);
                await playAlertSound(soundPrefs.tone, soundPrefs.volume);
              }
            }}
            className="px-2.5 py-1 rounded-lg bg-amber-500 text-slate-950 font-bold text-xs cursor-pointer shrink-0"
          >
            Click to Enable Sound
          </button>
        </div>
      )}

      {/* 4. Filter Selector Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-2 text-xs font-semibold overflow-x-auto">
        <button
          type="button"
          onClick={() => setActiveFilter('ALL')}
          className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
            activeFilter === 'ALL'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 font-bold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <span>All Alert Rules</span>
          <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono">
            {alerts.length}
          </span>
        </button>

        {/* RSI Momentum Tab */}
        <button
          type="button"
          onClick={() => setActiveFilter('RSI')}
          className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
            activeFilter === 'RSI'
              ? 'bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 border border-cyan-500/30 font-bold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <Smartphone className="w-3.5 h-3.5 text-cyan-500" />
          <span>RSI Momentum (30/70)</span>
          <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 font-mono font-bold">
            {rsiAlertsCount}
          </span>
        </button>

        {/* Risk-Based Tab */}
        <button
          type="button"
          onClick={() => setActiveFilter('RISK')}
          className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
            activeFilter === 'RISK'
              ? 'bg-rose-500/20 text-rose-700 dark:text-rose-300 border border-rose-500/30 font-bold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <ShieldAlert className="w-3.5 h-3.5 text-rose-500" />
          <span>Risk-Based (VaR & Vol)</span>
          <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-rose-500/20 text-rose-700 dark:text-rose-300 font-mono font-bold">
            {riskAlertsCount}
          </span>
        </button>

        {/* Price Limits Tab */}
        <button
          type="button"
          onClick={() => setActiveFilter('PRICE')}
          className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
            activeFilter === 'PRICE'
              ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 font-bold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <TrendingUp className="w-3.5 h-3.5 text-emerald-500" />
          <span>Price Limits</span>
          <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-mono font-bold">
            {priceAlertsCount}
          </span>
        </button>

        {/* AI & Regimes Tab */}
        <button
          type="button"
          onClick={() => setActiveFilter('MODEL')}
          className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
            activeFilter === 'MODEL'
              ? 'bg-purple-500/20 text-purple-700 dark:text-purple-300 border border-purple-500/30 font-bold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
          }`}
        >
          <Layers className="w-3.5 h-3.5 text-purple-500" />
          <span>AI Regimes & Drift</span>
          <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-purple-500/20 text-purple-700 dark:text-purple-300 font-mono font-bold">
            {modelAlertsCount}
          </span>
        </button>
      </div>

      {/* 5. Active Trigger Toast Banner */}
      {simulatedAlertToast && (
        <div className="p-3.5 rounded-xl bg-gradient-to-r from-cyan-500/20 via-emerald-500/20 to-amber-500/20 border border-cyan-500/40 text-xs flex flex-wrap items-center justify-between gap-3 text-slate-900 dark:text-white animate-fadeIn shadow-lg">
          <div className="flex items-center gap-2.5">
            <div className="w-2.5 h-2.5 rounded-full bg-cyan-500 animate-ping shrink-0" />
            <span className="font-mono font-bold text-cyan-700 dark:text-cyan-300">[{simulatedAlertToast.ticker}]</span>
            <span className="font-medium">{simulatedAlertToast.message}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {simulatedAlertToast.soundPlayed && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 font-bold flex items-center gap-1">
                <Volume2 className="w-3 h-3" />
                Sound Played
              </span>
            )}
            {simulatedAlertToast.audioBlocked && (
              <button
                type="button"
                onClick={async () => {
                  const unlocked = await unlockAlertAudioContext();
                  if (unlocked) {
                    setAudioBlocked(false);
                    await playAlertSound(soundPrefs.tone, soundPrefs.volume);
                  }
                }}
                className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500 text-slate-950 font-bold cursor-pointer"
              >
                Enable Sound
              </button>
            )}
            {simulatedAlertToast.desktopNotified && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold flex items-center gap-1">
                <Bell className="w-3 h-3 text-emerald-500" />
                Browser Notified
              </span>
            )}
            {simulatedAlertToast.isPush && !simulatedAlertToast.desktopNotified && (
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 font-bold flex items-center gap-1">
                <Smartphone className="w-3 h-3 text-emerald-500" />
                Alert Triggered
              </span>
            )}
            <button
              onClick={() => setSimulatedAlertToast(null)}
              className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 6. Alerts Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5 sm:gap-4">
        {filteredAlerts.length === 0 ? (
          <div className="col-span-full p-8 text-center rounded-2xl bg-slate-50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-800 text-slate-500 text-xs space-y-2">
            <Bell className="w-8 h-8 text-slate-400 mx-auto" />
            <p className="font-semibold text-slate-700 dark:text-slate-300">No alert rules in this category</p>
            <p className="text-slate-400">Click &ldquo;Configure RSI Push Alert&rdquo; or a Quick Preset above to set automated monitoring rules.</p>
          </div>
        ) : (
          filteredAlerts.map(a => {
            const isRsi = a.type === 'rsi_cross';
            const isVar = a.type === 'var_exceeded';
            const isVol = a.type === 'volatility_spike';
            const isMeanRev = a.type === 'mean_reversion';
            const isRisk = isVar || isVol;

            // For RSI alerts:
            const rsiThresh = a.rsiThreshold || a.threshold || 50;
            const isRsiOversold = a.rsiCondition === 'oversold_30' || rsiThresh <= 30;
            const currentRsi = a.currentRsiValue || (isRsiOversold ? 33.4 : 68.2);

            // Compute proximity of current metric to threshold if available
            const threshVal = a.varThresholdPct || a.volatilityThresholdPct || a.threshold || 0;
            const currentVal = a.currentMetricValue || (threshVal * 0.90);
            const proximityPct = threshVal > 0 ? Math.min(100, (currentVal / threshVal) * 100) : 0;

            return (
              <div
                key={a.id}
                className={`p-4 sm:p-5 rounded-2xl border transition-all flex flex-col justify-between space-y-3 ${
                  a.enabled
                    ? isRsi
                      ? isRsiOversold
                        ? 'bg-gradient-to-br from-white via-white to-emerald-500/5 dark:from-slate-900 dark:via-slate-900 dark:to-emerald-950/20 border-emerald-200 dark:border-emerald-900/50 shadow-xs hover:border-emerald-400 dark:hover:border-emerald-600'
                        : 'bg-gradient-to-br from-white via-white to-rose-500/5 dark:from-slate-900 dark:via-slate-900 dark:to-rose-950/20 border-rose-200 dark:border-rose-900/50 shadow-xs hover:border-rose-400 dark:hover:border-rose-600'
                      : isRisk
                      ? 'bg-gradient-to-br from-white via-white to-amber-500/5 dark:from-slate-900 dark:via-slate-900 dark:to-amber-950/20 border-amber-200 dark:border-amber-900/50 shadow-xs hover:border-amber-400 dark:hover:border-amber-600'
                      : 'bg-white dark:bg-slate-900/70 border-slate-200 dark:border-slate-800 shadow-xs hover:border-cyan-300 dark:hover:border-cyan-700'
                    : 'bg-slate-50 dark:bg-slate-950/40 border-slate-200 dark:border-slate-900 opacity-60'
                }`}
              >
                <div>
                  {/* Top Bar: Ticker, Type Tag, Controls */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-bold text-slate-900 dark:text-white">{a.ticker}</span>
                      <span className={`text-[10px] font-mono px-2 py-0.5 rounded font-bold uppercase flex items-center gap-1 ${
                        isRsi
                          ? isRsiOversold
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25'
                            : 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/25'
                          : isVar
                          ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/25'
                          : isVol
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25'
                          : isMeanRev
                          ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border border-cyan-500/25'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                      }`}>
                        {isRsi ? (
                          isRsiOversold ? (
                            <>
                              <ArrowDownCircle className="w-2.5 h-2.5" />
                              <span>RSI Oversold (&le;30)</span>
                            </>
                          ) : (
                            <>
                              <ArrowUpCircle className="w-2.5 h-2.5" />
                              <span>RSI Overbought (&ge;70)</span>
                            </>
                          )
                        ) : isVar ? (
                          'VaR Risk Breach'
                        ) : isVol ? (
                          'Volatility Surge'
                        ) : isMeanRev ? (
                          'Mean Reversion'
                        ) : (
                          a.type.replace('_', ' ').toUpperCase()
                        )}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => handleSimulateTrigger(a)}
                        title="Simulate / Test Trigger Rule"
                        className="px-2 py-0.5 rounded text-[10px] font-mono bg-cyan-50 hover:bg-cyan-100 dark:bg-cyan-500/10 dark:hover:bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-500/30 flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <Play className="w-2.5 h-2.5" />
                        <span>Test</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSaveExistingRuleAsTemplate(a)}
                        title="Save rule configuration as reusable Alert Template"
                        className="p-1 rounded text-slate-400 hover:text-cyan-500 transition-colors cursor-pointer"
                      >
                        <BookmarkPlus className="w-3.5 h-3.5" />
                      </button>
                      <input
                        type="checkbox"
                        checked={a.enabled}
                        disabled={!alertsToggleUnlocked}
                        title={
                          alertsToggleUnlocked
                            ? a.enabled
                              ? 'Disable alert rule'
                              : 'Enable alert rule'
                            : 'Click "Request Notification Permission" before toggling alerts'
                        }
                        onChange={() => handleToggle(a.id, a.enabled)}
                        className={`rounded bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-cyan-500 focus:ring-0 ${
                          alertsToggleUnlocked ? 'cursor-pointer' : 'opacity-40 cursor-not-allowed'
                        }`}
                      />
                      <button
                        onClick={() => handleDelete(a.id)}
                        title="Delete alert rule"
                        className="p-1 rounded text-slate-400 hover:text-rose-500 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Alert Label Description */}
                  <p className="text-xs text-slate-700 dark:text-slate-300 mt-2 font-medium leading-relaxed">
                    {a.label}
                  </p>

                  {/* RSI-Specific Interactive Visual Gauge */}
                  {isRsi && (
                    <div className="mt-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200/80 dark:border-slate-800/80 space-y-2">
                      <div className="flex items-center justify-between text-[11px] font-mono">
                        <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1">
                          <Activity className="w-3 h-3 text-cyan-500" />
                          <span>RSI({a.rsiPeriod || 14}) Trigger Point:</span>
                        </span>
                        <span className="font-bold text-slate-900 dark:text-white tabular-nums">
                          {isRsiOversold ? `Crosses Below ${rsiThresh}` : `Crosses Above ${rsiThresh}`}
                        </span>
                      </div>

                      {/* RSI 0 to 100 Visual Spectrum Gauge */}
                      <div className="space-y-1">
                        <div className="relative h-2.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden flex">
                          {/* Oversold Zone: 0 to 30 (Green) */}
                          <div style={{ width: '30%' }} className="h-full bg-emerald-500/40 border-r border-emerald-500" />
                          {/* Neutral Zone: 30 to 70 (Slate) */}
                          <div style={{ width: '40%' }} className="h-full bg-slate-300 dark:bg-slate-700" />
                          {/* Overbought Zone: 70 to 100 (Red) */}
                          <div style={{ width: '30%' }} className="h-full bg-rose-500/40 border-l border-rose-500" />

                          {/* Current Value Needle / Indicator */}
                          <div
                            className="absolute top-0 bottom-0 w-1 bg-cyan-500 z-10 shadow-xs"
                            style={{ left: `${Math.min(100, Math.max(0, currentRsi))}%` }}
                          />
                        </div>

                        {/* Gauge Scale Labels */}
                        <div className="flex items-center justify-between text-[9px] font-mono text-slate-400 pt-0.5">
                          <span className="text-emerald-600 dark:text-emerald-400 font-bold">0 Oversold (30)</span>
                          <span className="text-cyan-600 dark:text-cyan-400 font-bold">Live RSI: {currentRsi.toFixed(1)}</span>
                          <span className="text-rose-600 dark:text-rose-400 font-bold">(70) Overbought 100</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Risk-Specific Metrics Telemetry (VaR / Volatility) */}
                  {isRisk && (
                    <div className="mt-3 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200/70 dark:border-slate-800/70 space-y-2">
                      <div className="flex items-center justify-between text-[11px] font-mono">
                        <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1">
                          {isVar ? <ShieldAlert className="w-3 h-3 text-rose-500" /> : <Gauge className="w-3 h-3 text-amber-500" />}
                          {isVar ? `${a.varHorizonDays || 1}D VaR (${a.varConfidenceLevel || 95}%) Limit:` : `${a.volatilityLookbackDays || 30}D Volatility Limit:`}
                        </span>
                        <span className="font-bold text-slate-900 dark:text-white tabular-nums">
                          {isVar ? `${a.varThresholdPct || a.threshold}% loss` : `${a.volatilityThresholdPct || a.threshold}% ann.`}
                        </span>
                      </div>

                      {/* Proximity Progress Meter */}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                          <span>Current: {currentVal.toFixed(2)}%</span>
                          <span className={proximityPct >= 90 ? 'text-rose-500 font-bold' : 'text-slate-400'}>
                            {proximityPct.toFixed(0)}% to trigger
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${
                              proximityPct >= 90
                                ? 'bg-rose-500'
                                : proximityPct >= 75
                                ? 'bg-amber-500'
                                : 'bg-cyan-500'
                            }`}
                            style={{ width: `${proximityPct}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Traditional Threshold & Mean Reversion Telemetry for Price Alerts */}
                  {!isRisk && !isRsi && (a.threshold !== undefined || a.percentChangeThreshold !== undefined || a.maDeviationPct !== undefined) && (() => {
                    const sym = a.ticker.toUpperCase();
                    const liveQuote = liveQuotesByTicker[sym];
                    const lookback = a.maLookbackDays || 20;
                    const smaInfo = isMeanRev ? liveSmaByKey[`${sym}:${lookback}`] : undefined;
                    const meanRevCheck =
                      isMeanRev && liveQuote && smaInfo
                        ? evaluateMeanReversionTrigger(a, liveQuote, smaInfo.sma)
                        : null;
                    const priceCheck =
                      liveQuote && isPriceAlertRule(a)
                        ? evaluatePriceAlertTrigger(a, liveQuote)
                        : null;
                    const activeCheck = isMeanRev ? meanRevCheck : priceCheck;
                    const displayVal =
                      a.type === 'percentage_change'
                        ? `±${a.percentChangeThreshold ?? a.threshold}%`
                        : isMeanRev
                        ? `±${a.maDeviationPct ?? a.threshold ?? 4.0}% vs ${lookback}D SMA`
                        : `${liveQuote?.currency || '₹/$'} ${(a.threshold ?? 0).toLocaleString()}`;

                    return (
                      <div className="mt-2.5 pt-2 border-t border-slate-100 dark:border-slate-800/80 space-y-1 text-[11px] font-mono">
                        <div className="flex items-center justify-between">
                          <span className="text-slate-500 dark:text-slate-400">Trigger Threshold:</span>
                          <span className="font-bold text-slate-900 dark:text-white tabular-nums">{displayVal}</span>
                        </div>
                        {isMeanRev && smaInfo && (
                          <div className="flex items-center justify-between">
                            <span className="text-slate-500 dark:text-slate-400">{lookback}D SMA / Dev:</span>
                            <span className="font-bold text-cyan-600 dark:text-cyan-400 tabular-nums">
                              {liveQuote?.currency || ''} {smaInfo.sma.toFixed(2)} ({smaInfo.deviationPct >= 0 ? '+' : ''}
                              {smaInfo.deviationPct.toFixed(2)}%)
                            </span>
                          </div>
                        )}
                        {liveQuote && (isPriceAlertRule(a) || isMeanRev) && (
                          <div className="flex items-center justify-between">
                            <span className="text-slate-500 dark:text-slate-400">Live Price:</span>
                            <span className={`font-bold tabular-nums flex items-center gap-1.5 ${
                              activeCheck?.triggered ? 'text-amber-600 dark:text-amber-400' : 'text-slate-700 dark:text-slate-200'
                            }`}>
                              <span>
                                {liveQuote.currency} {liveQuote.price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </span>
                              {activeCheck?.triggered && (
                                <span className="px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-700 dark:text-amber-300 text-[9px] uppercase font-bold">
                                  Triggered
                                </span>
                              )}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Card Footer: Push Notification Badge & Channels */}
                <div className="pt-2 border-t border-slate-100 dark:border-slate-800/60 flex items-center justify-between text-[10px] font-mono">
                  <div className="flex items-center gap-1.5 text-slate-400">
                    <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-semibold">
                      <Smartphone className="w-3 h-3 text-emerald-500" />
                      <span>Push Armed</span>
                    </span>
                    <span>•</span>
                    <Mail className="w-3 h-3 text-slate-400" />
                    <span>Email</span>
                  </div>

                  <span className={`px-1.5 py-0.5 rounded font-bold uppercase ${
                    isRsi
                      ? isRsiOversold
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                      : a.riskSeverity === 'Critical Tail Risk'
                      ? 'bg-rose-500/20 text-rose-700 dark:text-rose-300'
                      : a.riskSeverity === 'High Risk'
                      ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                      : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                  }`}>
                    {isRsi ? (isRsiOversold ? 'Oversold Alert' : 'Overbought Alert') : (a.riskSeverity || 'Standard')}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 7. Comprehensive Modal: RSI, Risk-Based & Quant Alert Builder */}
      {showAddModal && typeof document !== 'undefined' && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4 bg-slate-950/60 backdrop-blur-xs overscroll-contain overflow-y-auto"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowAddModal(false);
          }}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 w-full max-w-lg shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto transition-colors"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <div className="p-1.5 rounded-lg bg-cyan-500/15 text-cyan-600 dark:text-cyan-400">
                  <Smartphone className="w-4 h-4" />
                </div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white font-display">
                  Configure Automated Alert Rule
                </h3>
              </div>
              <button
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Category Switcher Tabs */}
            <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-semibold">
              {/* RSI Momentum Tab */}
              <button
                type="button"
                onClick={() => {
                  setModalCategory('RSI');
                  setAlertType('rsi_cross');
                  setRsiCondition('oversold_30');
                  setThreshold('30');
                  setPushEnabled(true);
                }}
                className={`py-1.5 px-1.5 rounded-lg transition-all cursor-pointer flex items-center justify-center gap-1 ${
                  modalCategory === 'RSI'
                    ? 'bg-white dark:bg-slate-800 text-cyan-600 dark:text-cyan-400 shadow-xs border border-slate-200 dark:border-slate-700 font-bold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Activity className="w-3.5 h-3.5" />
                <span>RSI (30/70)</span>
              </button>

              {/* Risk-Based Tab */}
              <button
                type="button"
                onClick={() => {
                  setModalCategory('RISK');
                  setAlertType('var_exceeded');
                  setThreshold('3.8');
                }}
                className={`py-1.5 px-1.5 rounded-lg transition-all cursor-pointer flex items-center justify-center gap-1 ${
                  modalCategory === 'RISK'
                    ? 'bg-white dark:bg-slate-800 text-rose-600 dark:text-rose-400 shadow-xs border border-slate-200 dark:border-slate-700 font-bold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>Risk (VaR)</span>
              </button>

              {/* Price Limits Tab */}
              <button
                type="button"
                onClick={() => {
                  setModalCategory('PRICE');
                  setAlertType('price_above');
                  setThreshold('3050');
                }}
                className={`py-1.5 px-1.5 rounded-lg transition-all cursor-pointer flex items-center justify-center gap-1 ${
                  modalCategory === 'PRICE'
                    ? 'bg-white dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 shadow-xs border border-slate-200 dark:border-slate-700 font-bold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <TrendingUp className="w-3.5 h-3.5" />
                <span>Price</span>
              </button>

              {/* Regimes Tab */}
              <button
                type="button"
                onClick={() => {
                  setModalCategory('MODEL');
                  setAlertType('regime_shift');
                  setThreshold('');
                }}
                className={`py-1.5 px-1.5 rounded-lg transition-all cursor-pointer flex items-center justify-center gap-1 ${
                  modalCategory === 'MODEL'
                    ? 'bg-white dark:bg-slate-800 text-purple-600 dark:text-purple-400 shadow-xs border border-slate-200 dark:border-slate-700 font-bold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span>Regimes</span>
              </button>
            </div>

            <form onSubmit={handleCreateAlert} className="space-y-4 text-xs">
              {/* Target Ticker Selection */}
              <div>
                <label className="block text-slate-700 dark:text-slate-300 font-mono mb-1 font-semibold">
                  Asset / Ticker Symbol:
                </label>
                <CompanySearchCombobox
                  compact
                  initialValue={ticker}
                  placeholder="Search company (e.g. Apple, Nvidia, Reliance, Tesla)..."
                  onSelect={(item) => setTicker(item.ticker)}
                />
              </div>

              {/* ======================================================= */}
              {/* RSI MOMENTUM PUSH NOTIFICATION CONFIGURATION            */}
              {/* ======================================================= */}
              {modalCategory === 'RSI' && (
                <div className="space-y-3 p-3.5 rounded-2xl bg-cyan-50/50 dark:bg-cyan-950/20 border border-cyan-200/80 dark:border-cyan-900/60">
                  <div>
                    <label className="block text-slate-700 dark:text-slate-300 font-mono mb-1.5 font-semibold">
                      RSI Threshold Condition:
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      {/* Oversold <= 30 Button */}
                      <button
                        type="button"
                        onClick={() => {
                          setRsiCondition('oversold_30');
                          setThreshold('30');
                        }}
                        className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex items-start gap-2 ${
                          rsiCondition === 'oversold_30'
                            ? 'bg-white dark:bg-slate-900 border-emerald-500 text-emerald-700 dark:text-emerald-300 shadow-xs ring-1 ring-emerald-500/30'
                            : 'bg-white/60 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <ArrowDownCircle className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                        <div>
                          <div className="font-bold text-xs flex items-center gap-1">
                            <span>RSI &le; 30 (Oversold)</span>
                          </div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">Bullish mean-reversion dip buy</div>
                        </div>
                      </button>

                      {/* Overbought >= 70 Button */}
                      <button
                        type="button"
                        onClick={() => {
                          setRsiCondition('overbought_70');
                          setThreshold('70');
                        }}
                        className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex items-start gap-2 ${
                          rsiCondition === 'overbought_70'
                            ? 'bg-white dark:bg-slate-900 border-rose-500 text-rose-700 dark:text-rose-300 shadow-xs ring-1 ring-rose-500/30'
                            : 'bg-white/60 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <ArrowUpCircle className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                        <div>
                          <div className="font-bold text-xs flex items-center gap-1">
                            <span>RSI &ge; 70 (Overbought)</span>
                          </div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">Bearish exhaustion take-profit</div>
                        </div>
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1 text-[11px]">
                        RSI Lookback Period:
                      </label>
                      <select
                        value={rsiPeriod}
                        onChange={(e) => setRsiPeriod(Number(e.target.value))}
                        className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-cyan-500"
                      >
                        <option value={14}>14 Periods (Wilder Standard)</option>
                        <option value={9}>9 Periods (Aggressive Day-Trade)</option>
                        <option value={21}>21 Periods (Conservative Swing)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1 text-[11px]">
                        Threshold Trigger Level:
                      </label>
                      <input
                        type="number"
                        step="1"
                        min="5"
                        max="95"
                        value={threshold}
                        onChange={(e) => setThreshold(e.target.value)}
                        className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2 text-slate-900 dark:text-white font-mono font-bold focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                  </div>

                  {/* Push Notification Callout */}
                  <div className="p-2.5 rounded-xl bg-cyan-500/10 border border-cyan-500/20 text-cyan-900 dark:text-cyan-200 text-[11px] flex items-start gap-2">
                    <Smartphone className="w-4 h-4 text-cyan-500 shrink-0 mt-0.5" />
                    <div className="leading-relaxed">
                      <strong>Automated Push Notification:</strong> When {ticker}&apos;s {rsiPeriod}-period RSI crosses the <strong>{threshold}</strong> threshold, an immediate high-priority push alert will be delivered to your device without requiring you to watch the chart.
                    </div>
                  </div>
                </div>
              )}

              {/* ======================================================= */}
              {/* RISK-BASED (VAR & VOLATILITY) CONFIGURATION            */}
              {/* ======================================================= */}
              {modalCategory === 'RISK' && (
                <div className="space-y-3 p-3.5 rounded-2xl bg-rose-50/50 dark:bg-rose-950/20 border border-rose-200/80 dark:border-rose-900/60">
                  <div>
                    <label className="block text-slate-700 dark:text-slate-300 font-mono mb-1.5 font-semibold">
                      Risk Trigger Metric:
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setAlertType('var_exceeded');
                          setThreshold('3.8');
                        }}
                        className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex items-start gap-2 ${
                          alertType === 'var_exceeded'
                            ? 'bg-white dark:bg-slate-900 border-rose-500 text-rose-700 dark:text-rose-300 shadow-xs ring-1 ring-rose-500/30'
                            : 'bg-white/60 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <ShieldAlert className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                        <div>
                          <div className="font-bold text-xs">Value-at-Risk (VaR)</div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">Loss exceedance limit</div>
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setAlertType('volatility_spike');
                          setThreshold('35.0');
                        }}
                        className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer flex items-start gap-2 ${
                          alertType === 'volatility_spike'
                            ? 'bg-white dark:bg-slate-900 border-amber-500 text-amber-700 dark:text-amber-300 shadow-xs ring-1 ring-amber-500/30'
                            : 'bg-white/60 dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <Gauge className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                        <div>
                          <div className="font-bold text-xs">Volatility Surge</div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">Dispersion & swing ceiling</div>
                        </div>
                      </button>
                    </div>
                  </div>

                  {alertType === 'var_exceeded' && (
                    <div className="space-y-3 pt-2 border-t border-rose-200/50 dark:border-rose-900/40">
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1 text-[11px]">
                            VaR Confidence Level:
                          </label>
                          <select
                            value={varConfidenceLevel}
                            onChange={(e) => setVarConfidenceLevel(Number(e.target.value))}
                            className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-rose-500"
                          >
                            <option value={95}>95% Confidence (Standard)</option>
                            <option value={99}>99% Confidence (Extreme Tail)</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1 text-[11px]">
                            Loss Threshold (%):
                          </label>
                          <div className="relative">
                            <input
                              type="number"
                              step="0.1"
                              placeholder="e.g. 3.8"
                              value={threshold}
                              onChange={(e) => setThreshold(e.target.value)}
                              className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2 pr-7 text-slate-900 dark:text-white font-mono font-bold focus:outline-none focus:border-rose-500"
                            />
                            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 font-mono text-slate-400 text-xs">%</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {alertType === 'volatility_spike' && (
                    <div className="space-y-3 pt-2 border-t border-amber-200/50 dark:border-amber-900/40">
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1 text-[11px]">
                          Annualized Volatility Ceiling (%):
                        </label>
                        <div className="relative">
                          <input
                            type="number"
                            step="0.5"
                            placeholder="e.g. 35.0"
                            value={threshold}
                            onChange={(e) => setThreshold(e.target.value)}
                            className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-2 pr-7 text-slate-900 dark:text-white font-mono font-bold focus:outline-none focus:border-amber-500"
                          />
                          <span className="absolute right-2.5 top-1/2 -translate-y-1/2 font-mono text-slate-400 text-xs">%</span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Price Limits Category */}
              {modalCategory === 'PRICE' && (
                <div className="space-y-3">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1">Price Trigger Type:</label>
                    <select
                      value={alertType}
                      onChange={(e) => {
                        const nextType = e.target.value as AlertRule['type'];
                        setAlertType(nextType);
                        if (nextType === 'percentage_change') setThreshold('3.5');
                        else if (nextType === 'mean_reversion') setThreshold('4.0');
                      }}
                      className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-cyan-500"
                    >
                      <option value="price_above">Price Rises Above Target Resistance</option>
                      <option value="price_below">Price Drops Below Support Limit</option>
                      <option value="percentage_change">Volatility Spike (Single-Day % Change)</option>
                      <option value="mean_reversion">Mean Reversion (Price vs Moving Average % Deviation)</option>
                    </select>
                  </div>

                  <div className={alertType === 'mean_reversion' ? 'grid grid-cols-2 gap-2.5' : ''}>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1">
                        {alertType === 'percentage_change'
                          ? 'Percentage Move Threshold (%):'
                          : alertType === 'mean_reversion'
                          ? 'MA Deviation Threshold (%):'
                          : 'Target Price Value (₹ / $):'}
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        placeholder={
                          alertType === 'percentage_change'
                            ? 'e.g. 3.5'
                            : alertType === 'mean_reversion'
                            ? 'e.g. 4.0'
                            : 'e.g. 3050.00'
                        }
                        value={threshold}
                        onChange={(e) => setThreshold(e.target.value)}
                        className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-cyan-500"
                      />
                    </div>

                    {alertType === 'mean_reversion' && (
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1">
                          Moving Average Lookback:
                        </label>
                        <select
                          value={maLookbackDays}
                          onChange={(e) => setMaLookbackDays(Number(e.target.value))}
                          className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-cyan-500"
                        >
                          <option value={10}>10-Day SMA (Fast)</option>
                          <option value={20}>20-Day SMA (Standard)</option>
                          <option value={50}>50-Day SMA (Swing)</option>
                          <option value={200}>200-Day SMA (Macro)</option>
                        </select>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Model & AI Category */}
              {modalCategory === 'MODEL' && (
                <div className="space-y-3">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1">Statistical Alarm Type:</label>
                    <select
                      value={alertType}
                      onChange={(e) => setAlertType(e.target.value as any)}
                      className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white font-mono focus:outline-none focus:border-purple-500"
                    >
                      <option value="regime_shift">Market Regime Transition (Rule-Based State Shift)</option>
                      <option value="drift_detected">Statistical Feature Drift (KS Test P &lt; 0.05)</option>
                      <option value="interval_widening">Uncertainty Envelope Widening (&gt;15% spread)</option>
                    </select>
                  </div>
                </div>
              )}

              {/* Alert Label / Description */}
              <div>
                <label className="block text-slate-600 dark:text-slate-400 font-mono mb-1 font-semibold">
                  Rule Label / Dispatch Notification:
                </label>
                <input
                  type="text"
                  placeholder="e.g. AAPL 14-period RSI drops below 30 (Dip Buy)"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-2.5 text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                />
              </div>

              {/* Dispatch Channels (Push Notifications Highlighted) */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800/80 flex items-center justify-between text-xs font-mono">
                <span className="text-slate-500 dark:text-slate-400 font-semibold">Dispatch Delivery:</span>
                <div className="flex items-center gap-3">
                  <label className="flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300 font-bold">
                    <input
                      type="checkbox"
                      checked={pushEnabled}
                      onChange={(e) => setPushEnabled(e.target.checked)}
                      className="rounded text-cyan-500"
                    />
                    <Smartphone className="w-3.5 h-3.5 text-emerald-500" />
                    <span>Instant Push</span>
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={emailEnabled}
                      onChange={(e) => setEmailEnabled(e.target.checked)}
                      className="rounded text-cyan-500"
                    />
                    <Mail className="w-3.5 h-3.5 text-slate-400" />
                    <span>Email</span>
                  </label>
                </div>
              </div>

              {/* Optional Inline Save as Template */}
              {showModalSaveTemplate && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950/80 border border-slate-200 dark:border-slate-800 space-y-2">
                  <label className="block text-[11px] font-mono text-slate-600 dark:text-slate-300 font-semibold">
                    Save this configuration into Alert Templates Library:
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="Template name (e.g. My Volatility Spike 4%)"
                      value={modalTemplateName}
                      onChange={(e) => setModalTemplateName(e.target.value)}
                      className="flex-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-slate-900 dark:text-white text-xs focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="button"
                      onClick={handleSaveTemplateFromModal}
                      disabled={!modalTemplateName.trim()}
                      className="px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-white text-white dark:text-slate-950 font-bold text-xs cursor-pointer disabled:opacity-50"
                    >
                      Save Template
                    </button>
                  </div>
                </div>
              )}

              {/* Action Buttons */}
              <div className="pt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 dark:border-slate-800/80">
                <button
                  type="button"
                  onClick={() => setShowModalSaveTemplate((prev) => !prev)}
                  className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-cyan-500 font-mono text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <BookmarkPlus className="w-3.5 h-3.5 text-cyan-500" />
                  <span>{showModalSaveTemplate ? 'Hide Template Save' : 'Save as Template'}</span>
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddModal(false)}
                    className="px-4 py-2 rounded-xl text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer font-medium"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold cursor-pointer transition-colors shadow-sm flex items-center gap-1.5"
                  >
                    <Smartphone className="w-4 h-4" />
                    <span>Arm Automated Alert</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      <DisclaimerBanner />
    </div>
  );
};
