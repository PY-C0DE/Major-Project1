import { AlertRule } from '../types';

export type AlertTemplateCategory = 'PRICE' | 'RISK' | 'RSI' | 'MODEL';

export interface AlertTemplate {
  id: string;
  name: string;
  description: string;
  category: AlertTemplateCategory;
  alertType: AlertRule['type'];
  threshold: string;
  percentChangeThreshold?: number;
  maLookbackDays?: number;
  maDeviationPct?: number;
  rsiCondition?: 'oversold_30' | 'overbought_70' | 'custom';
  rsiPeriod?: number;
  varConfidenceLevel?: number;
  varHorizonDays?: number;
  volatilityLookbackDays?: number;
  volatilityMetric?: 'annualized' | 'parkinson' | 'atr_pct';
  riskSeverity?: 'Warning' | 'High Risk' | 'Critical Tail Risk';
  isBuiltIn: boolean;
  createdAt: string;
}

export const ALERT_TEMPLATES_STORAGE_KEY = 'alphaquant_alert_templates_v1';
export const ALERT_TEMPLATES_EVENT = 'alphaquant:alert-templates-changed';

export const BUILTIN_ALERT_TEMPLATES: AlertTemplate[] = [
  {
    id: 'tpl-volatility-spike',
    name: 'Volatility Spike',
    description: 'Detects sudden single-day price changes of ±3.5% or more to capture sharp intraday breakouts or sell-offs.',
    category: 'PRICE',
    alertType: 'percentage_change',
    threshold: '3.5',
    percentChangeThreshold: 3.5,
    riskSeverity: 'High Risk',
    isBuiltIn: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'tpl-mean-reversion',
    name: 'Mean Reversion',
    description: 'Monitors live price-to-moving-average deviations (±4.0% from 20-day SMA) for mean-reverting entry/exit signals.',
    category: 'PRICE',
    alertType: 'mean_reversion',
    threshold: '4.0',
    maLookbackDays: 20,
    maDeviationPct: 4.0,
    riskSeverity: 'Warning',
    isBuiltIn: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'tpl-rsi-oversold',
    name: 'RSI Oversold Reversal',
    description: 'Flags oversold momentum exhaustion when the 14-period RSI crosses below 30.0.',
    category: 'RSI',
    alertType: 'rsi_cross',
    threshold: '30',
    rsiCondition: 'oversold_30',
    rsiPeriod: 14,
    riskSeverity: 'Warning',
    isBuiltIn: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'tpl-tail-var-limit',
    name: 'Tail Risk VaR Breach',
    description: 'Alerts when 1-day 95% parametric Value-at-Risk exceeds a 3.8% downside tail-loss limit.',
    category: 'RISK',
    alertType: 'var_exceeded',
    threshold: '3.8',
    varConfidenceLevel: 95,
    varHorizonDays: 1,
    riskSeverity: 'Critical Tail Risk',
    isBuiltIn: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  },
  {
    id: 'tpl-realized-vol-surge',
    name: 'Realized Volatility Surge',
    description: 'Tracks 30-day annualized realized volatility surging above a 35.0% risk ceiling.',
    category: 'RISK',
    alertType: 'volatility_spike',
    threshold: '35.0',
    volatilityLookbackDays: 30,
    volatilityMetric: 'annualized',
    riskSeverity: 'High Risk',
    isBuiltIn: true,
    createdAt: '2026-01-01T00:00:00.000Z'
  }
];

function sanitizeStoredTemplates(rawList: unknown): AlertTemplate[] {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .filter((item) => typeof item.id === 'string' && typeof item.name === 'string' && typeof item.alertType === 'string')
    .map((item) => ({
      id: String(item.id),
      name: String(item.name).trim(),
      description: String(item.description || ''),
      category:
        item.category === 'RISK' || item.category === 'RSI' || item.category === 'MODEL'
          ? item.category
          : 'PRICE',
      alertType: item.alertType as AlertRule['type'],
      threshold: String(item.threshold ?? ''),
      percentChangeThreshold:
        typeof item.percentChangeThreshold === 'number' ? item.percentChangeThreshold : undefined,
      maLookbackDays: typeof item.maLookbackDays === 'number' ? item.maLookbackDays : undefined,
      maDeviationPct: typeof item.maDeviationPct === 'number' ? item.maDeviationPct : undefined,
      rsiCondition:
        item.rsiCondition === 'oversold_30' || item.rsiCondition === 'overbought_70' || item.rsiCondition === 'custom'
          ? item.rsiCondition
          : undefined,
      rsiPeriod: typeof item.rsiPeriod === 'number' ? item.rsiPeriod : undefined,
      varConfidenceLevel: typeof item.varConfidenceLevel === 'number' ? item.varConfidenceLevel : undefined,
      varHorizonDays: typeof item.varHorizonDays === 'number' ? item.varHorizonDays : undefined,
      volatilityLookbackDays:
        typeof item.volatilityLookbackDays === 'number' ? item.volatilityLookbackDays : undefined,
      volatilityMetric:
        item.volatilityMetric === 'parkinson' || item.volatilityMetric === 'atr_pct'
          ? item.volatilityMetric
          : item.volatilityMetric === 'annualized'
          ? 'annualized'
          : undefined,
      riskSeverity:
        item.riskSeverity === 'Critical Tail Risk' || item.riskSeverity === 'High Risk'
          ? item.riskSeverity
          : 'Warning',
      isBuiltIn: false,
      createdAt: String(item.createdAt || new Date().toISOString())
    }));
}

export function readCustomAlertTemplates(): AlertTemplate[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return [];
    }
    const raw = window.localStorage.getItem(ALERT_TEMPLATES_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeStoredTemplates(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeCustomAlertTemplates(templates: AlertTemplate[]): void {
  const customOnly = templates.filter((t) => !t.isBuiltIn);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(ALERT_TEMPLATES_STORAGE_KEY, JSON.stringify(customOnly));
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent<AlertTemplate[]>(ALERT_TEMPLATES_EVENT, {
          detail: [...BUILTIN_ALERT_TEMPLATES, ...customOnly]
        })
      );
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function readAlertTemplates(): AlertTemplate[] {
  return [...BUILTIN_ALERT_TEMPLATES, ...readCustomAlertTemplates()];
}

export function saveCustomAlertTemplate(
  input: Omit<AlertTemplate, 'id' | 'isBuiltIn' | 'createdAt'> & { id?: string }
): AlertTemplate[] {
  const cleanName = input.name.trim();
  if (!cleanName) {
    return readAlertTemplates();
  }
  const newTemplate: AlertTemplate = {
    ...input,
    name: cleanName,
    description:
      input.description.trim() ||
      `Custom ${input.alertType.replace('_', ' ')} configuration (${input.threshold || 'default'}).`,
    id: input.id || `tpl-custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    isBuiltIn: false,
    createdAt: new Date().toISOString()
  };
  const existing = readCustomAlertTemplates();
  const nextCustom = [newTemplate, ...existing];
  writeCustomAlertTemplates(nextCustom);
  return [...BUILTIN_ALERT_TEMPLATES, ...nextCustom];
}

export function deleteCustomAlertTemplate(templateId: string): AlertTemplate[] {
  const existing = readCustomAlertTemplates();
  const nextCustom = existing.filter((t) => t.id !== templateId);
  writeCustomAlertTemplates(nextCustom);
  return [...BUILTIN_ALERT_TEMPLATES, ...nextCustom];
}

export function subscribeAlertTemplates(listener: (templates: AlertTemplate[]) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onCustom = (event: Event) => {
    const customEvent = event as CustomEvent<AlertTemplate[]>;
    listener(customEvent.detail ?? readAlertTemplates());
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === ALERT_TEMPLATES_STORAGE_KEY) {
      listener(readAlertTemplates());
    }
  };
  window.addEventListener(ALERT_TEMPLATES_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(ALERT_TEMPLATES_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

export function buildAlertLabelFromTemplate(template: AlertTemplate, ticker: string): string {
  const cleanTicker = ticker.trim().toUpperCase() || 'RELIANCE.NS';
  if (template.alertType === 'percentage_change') {
    const pct = template.percentChangeThreshold ?? (parseFloat(template.threshold) || 3.5);
    return `${template.name}: ${cleanTicker} moves >= ±${pct}% in a session`;
  }
  if (template.alertType === 'mean_reversion') {
    const dev = template.maDeviationPct ?? (parseFloat(template.threshold) || 4.0);
    const lookback = template.maLookbackDays || 20;
    return `${template.name}: ${cleanTicker} deviates >= ±${dev}% from ${lookback}D SMA`;
  }
  if (template.alertType === 'rsi_cross') {
    const period = template.rsiPeriod || 14;
    const thresh = template.threshold || '30';
    const dir = Number(thresh) <= 50 ? 'drops below' : 'rises above';
    return `${template.name}: ${cleanTicker} ${period}-period RSI ${dir} ${thresh}`;
  }
  if (template.alertType === 'var_exceeded') {
    const conf = template.varConfidenceLevel || 95;
    const horizon = template.varHorizonDays || 1;
    return `${template.name}: ${cleanTicker} ${horizon}D VaR (${conf}%) exceeds ${template.threshold || '3.8'}%`;
  }
  if (template.alertType === 'volatility_spike') {
    const lookback = template.volatilityLookbackDays || 30;
    return `${template.name}: ${cleanTicker} ${lookback}D volatility exceeds ${template.threshold || '35'}%`;
  }
  return `${template.name}: ${cleanTicker} (${template.threshold || 'Active'})`;
}

export function buildAlertPayloadFromTemplate(
  template: AlertTemplate,
  ticker: string
): Partial<AlertRule> & { ticker: string; type: AlertRule['type']; label: string } {
  const cleanTicker = ticker.trim().toUpperCase() || 'RELIANCE.NS';
  const numericVal = template.threshold ? parseFloat(template.threshold) : undefined;
  const isRsi = template.alertType === 'rsi_cross';
  const isVar = template.alertType === 'var_exceeded';
  const isVol = template.alertType === 'volatility_spike';
  const isPctMove = template.alertType === 'percentage_change';
  const isMeanRev = template.alertType === 'mean_reversion';

  return {
    ticker: cleanTicker,
    type: template.alertType,
    threshold: Number.isFinite(numericVal as number) ? numericVal : undefined,
    percentChangeThreshold: isPctMove
      ? template.percentChangeThreshold ?? (Number.isFinite(numericVal as number) ? numericVal : 3.5)
      : undefined,
    maLookbackDays: isMeanRev ? template.maLookbackDays || 20 : undefined,
    maDeviationPct: isMeanRev
      ? template.maDeviationPct ?? (Number.isFinite(numericVal as number) ? numericVal : 4.0)
      : undefined,
    label: buildAlertLabelFromTemplate(template, cleanTicker),
    rsiThreshold: isRsi ? numericVal : undefined,
    rsiCondition: isRsi ? template.rsiCondition || 'oversold_30' : undefined,
    rsiPeriod: isRsi ? template.rsiPeriod || 14 : undefined,
    currentRsiValue: isRsi ? (numericVal && numericVal <= 30 ? 33.4 : 68.2) : undefined,
    direction: isRsi ? (numericVal && numericVal <= 30 ? 'below' : 'above') : undefined,
    varConfidenceLevel: isVar ? template.varConfidenceLevel || 95 : undefined,
    varHorizonDays: isVar ? template.varHorizonDays || 1 : undefined,
    varThresholdPct: isVar ? numericVal : undefined,
    volatilityThresholdPct: isVol ? numericVal : undefined,
    volatilityLookbackDays: isVol ? template.volatilityLookbackDays || 30 : undefined,
    volatilityMetric: isVol ? template.volatilityMetric || 'annualized' : undefined,
    riskCategory: isRsi
      ? 'RSI Momentum'
      : isVar
      ? 'Value-at-Risk (VaR)'
      : isVol
      ? 'Volatility Surge'
      : 'Price & Technical',
    riskSeverity: template.riskSeverity || 'Warning',
    currentMetricValue: isVar
      ? numericVal
        ? numericVal * 0.88
        : 3.2
      : isVol
      ? numericVal
        ? numericVal * 0.92
        : 32.5
      : undefined,
    emailEnabled: true,
    pushEnabled: true,
    channels: ['email', 'push']
  };
}
