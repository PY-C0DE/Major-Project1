/**
 * AlphaQuant AI - Main Application Component
 * Enforces Home Page first-view and requires authentication (Login / Sign Up)
 * to access protected features like the Dashboard, Watchlist, and Portfolio.
 */

import React, { useState, useEffect } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { FxProvider } from './context/FxContext';
import { api } from './services/api';
import {
  dispatchBrowserNotification,
  evaluateMeanReversionTrigger,
  evaluatePriceAlertTrigger,
  getBrowserNotificationPermission,
  isMeanReversionAlertRule,
  isPriceAlertRule,
  playAlertSound,
  readAlertSoundPreferences,
  recordTriggeredAlert,
  shouldTriggerWithCooldown
} from './utils/alertNotifications';
import {
  LayoutDashboard,
  LineChart,
  Briefcase,
  BookmarkCheck,
  BarChart3,
  User
} from 'lucide-react';
import { Navbar } from './components/Navbar';
import { Sidebar } from './components/Sidebar';
import { AuthModal, AuthModalMode } from './components/AuthModal';
import { CustomerChatbot } from './components/CustomerChatbot';
import { OptionsAnalyticsModal } from './components/OptionsAnalyticsModal';
import { AutomatedBacktestingModal } from './components/AutomatedBacktestingModal';
import { BrokerRouterModal } from './components/BrokerRouterModal';
import { SocialCopyTradeModal } from './components/SocialCopyTradeModal';
import { AIPortfolioOptimizerModal } from './components/AIPortfolioOptimizerModal';
import { ProductTourModal } from './components/ProductTourModal';
import { NewInvestorGuideModal } from './components/NewInvestorGuideModal';
import { CookieConsentBanner } from './components/CookieConsentBanner';

import { LandingPage } from './pages/LandingPage';
import { DashboardPage } from './pages/DashboardPage';
import { StockDetailPage } from './pages/StockDetailPage';
import { MarketsPage } from './pages/MarketsPage';
import { PortfolioPage } from './pages/PortfolioPage';
import { WatchlistPage } from './pages/WatchlistPage';
import { NewsPage } from './pages/NewsPage';
import { ModelPerformancePage } from './pages/ModelPerformancePage';
import { DriftMonitorPage } from './pages/DriftMonitorPage';
import { AlertsPage } from './pages/AlertsPage';
import { AccountPage } from './pages/AccountPage';
import { InvestorGuidePage } from './pages/InvestorGuidePage';
import { LegalPage } from './pages/LegalPage';

const DEFAULT_TICKER = 'RELIANCE.NS';
const PREFERRED_TICKER_FALLBACK_KEY = 'alphaquant_preferred_ticker_v1';

function getPreferredTickerKey(userId?: string): string {
  return userId ? `alphaquant_preferred_ticker_${userId}` : 'alphaquant_preferred_ticker_guest';
}

function readStoredPreferredTicker(userId?: string): string {
  try {
    if (typeof window === 'undefined') return DEFAULT_TICKER;
    const scoped = userId ? window.localStorage.getItem(getPreferredTickerKey(userId)) : null;
    const saved = scoped || window.localStorage.getItem(PREFERRED_TICKER_FALLBACK_KEY);
    if (saved && saved.trim().length > 0 && saved.trim().length <= 24) {
      return saved.trim().toUpperCase();
    }
  } catch {}
  return DEFAULT_TICKER;
}

async function writeStoredPreferredTicker(ticker: string, userId?: string): Promise<void> {
  const clean = ticker.trim().toUpperCase();
  if (!clean) return;
  try {
    if (typeof window !== 'undefined') {
      if (userId) {
        window.localStorage.setItem(getPreferredTickerKey(userId), clean);
        const profileKey = `alphaquant_user_profile_${userId}`;
        const rawProfile = window.localStorage.getItem(profileKey);
        if (rawProfile) {
          try {
            const parsed = JSON.parse(rawProfile);
            if (parsed && parsed.id === userId) {
              window.localStorage.setItem(profileKey, JSON.stringify({ ...parsed, preferredTicker: clean }));
            }
          } catch {}
        }
      }
      window.localStorage.setItem(PREFERRED_TICKER_FALLBACK_KEY, clean);
    }
  } catch {}

  if (userId) {
    try {
      const saved = await api.updateProfile({ preferredTicker: clean });
      if (typeof window !== 'undefined' && saved?.id) {
        window.localStorage.setItem(`alphaquant_user_profile_${saved.id}`, JSON.stringify(saved));
      }
    } catch (err) {
      console.warn('Preferred ticker saved locally; remote profile sync failed:', err);
    }
  }
}

function AppContent() {
  const { user, isAuthenticated, isLoading } = useAuth();
  // Open Home page first by default
  const [activeTab, setActiveTab] = useState<string>('home');
  const [selectedTicker, setSelectedTicker] = useState<string>(() => readStoredPreferredTicker(user?.id));
  const [authModalOpen, setAuthModalOpen] = useState<boolean>(false);
  const [authMode, setAuthMode] = useState<AuthModalMode>('login');
  const [authTokenFromUrl, setAuthTokenFromUrl] = useState<string>('');
  const [portfolioAddTicker, setPortfolioAddTicker] = useState<string | undefined>(undefined);

  // Institutional Terminal Modals
  const [optionsModalOpen, setOptionsModalOpen] = useState<boolean>(false);
  const [backtestModalOpen, setBacktestModalOpen] = useState<boolean>(false);
  const [brokerModalOpen, setBrokerModalOpen] = useState<boolean>(false);
  const [socialModalOpen, setSocialModalOpen] = useState<boolean>(false);
  const [optimizerModalOpen, setOptimizerModalOpen] = useState<boolean>(false);
  const [tourModalOpen, setTourModalOpen] = useState<boolean>(false);
  const [guideModalOpen, setGuideModalOpen] = useState<boolean>(false);

  const isPublicLegalTab = activeTab === 'legal-terms' || activeTab === 'legal-privacy';

  // Detect email verification or password reset tokens in URL search params
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const verifyToken = params.get('verifyToken');
    const resetToken = params.get('resetToken');
    if (verifyToken) {
      setAuthTokenFromUrl(verifyToken);
      setAuthMode('verify');
      setAuthModalOpen(true);
      window.history.replaceState({}, '', window.location.pathname);
    } else if (resetToken) {
      setAuthTokenFromUrl(resetToken);
      setAuthMode('reset');
      setAuthModalOpen(true);
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  // Sync saved preferred ticker whenever authenticated user or their DB profile loads/changes
  useEffect(() => {
    const dbPreferred = user?.preferredTicker?.trim().toUpperCase();
    const resolved = dbPreferred || readStoredPreferredTicker(user?.id);
    setSelectedTicker(resolved);
    if (user?.id && dbPreferred) {
      try {
        window.localStorage.setItem(getPreferredTickerKey(user.id), dbPreferred);
        window.localStorage.setItem(PREFERRED_TICKER_FALLBACK_KEY, dbPreferred);
      } catch {}
    }
  }, [user?.id, user?.preferredTicker]);

  // When authentication status changes to true from false, default to dashboard
  useEffect(() => {
    if (isAuthenticated && activeTab === 'home') {
      setActiveTab('dashboard');
    } else if (!isAuthenticated && activeTab !== 'legal-terms' && activeTab !== 'legal-privacy') {
      setActiveTab('home');
    }
  }, [isAuthenticated]);

  const handleChangePreferredTicker = (ticker: string) => {
    const clean = ticker.trim().toUpperCase();
    if (!clean) return;
    setSelectedTicker(clean);
    writeStoredPreferredTicker(clean, user?.id);
  };

  const handleSelectTicker = (ticker: string) => {
    if (!isAuthenticated) {
      setAuthTokenFromUrl('');
      setAuthMode('login');
      setAuthModalOpen(true);
      return;
    }
    handleChangePreferredTicker(ticker);
    setActiveTab('analysis');
  };

  const handleOpenAuth = (mode: AuthModalMode) => {
    setAuthTokenFromUrl('');
    setAuthMode(mode);
    setAuthModalOpen(true);
  };

  const handleOpenAddHolding = (ticker: string) => {
    if (!isAuthenticated) {
      setAuthTokenFromUrl('');
      setAuthMode('login');
      setAuthModalOpen(true);
      return;
    }
    setPortfolioAddTicker(ticker);
    setActiveTab('portfolio');
  };

  const handleTabChange = (tab: string) => {
    const publicTabs = new Set(['home', 'legal-terms', 'legal-privacy']);
    if (!isAuthenticated && !publicTabs.has(tab)) {
      setAuthTokenFromUrl('');
      setAuthMode('login');
      setAuthModalOpen(true);
      return;
    }
    setActiveTab(tab);
  };

  const handleTourAction = (actionId: string) => {
    if (actionId.startsWith('nav:')) {
      handleTabChange(actionId.replace('nav:', ''));
    } else if (actionId === 'open:options') {
      setOptionsModalOpen(true);
    } else if (actionId === 'open:backtest') {
      setBacktestModalOpen(true);
    } else if (actionId === 'open:broker') {
      setBrokerModalOpen(true);
    } else if (actionId === 'open:social') {
      setSocialModalOpen(true);
    } else if (actionId === 'open:optimizer') {
      setOptimizerModalOpen(true);
    } else if (actionId === 'open:guide') {
      setGuideModalOpen(true);
    }
  };

  // Background price alert surveillance when authenticated outside AlertsPage
  useEffect(() => {
    if (!isAuthenticated || activeTab === 'alerts') return;
    let cancelled = false;

    const checkBackgroundPriceAlerts = async () => {
      try {
        const rules = await api.getAlerts();
        if (cancelled) return;
        const enabledPriceAlerts = rules.filter(
          (a) => a.enabled && (isPriceAlertRule(a) || isMeanReversionAlertRule(a)) && a.ticker && a.ticker !== 'ALL'
        );
        if (enabledPriceAlerts.length === 0) return;

        const uniqueTickers = Array.from(new Set(enabledPriceAlerts.map((a) => a.ticker.toUpperCase())));
        const meanRevPairs = Array.from(
          new Map(
            enabledPriceAlerts
              .filter(isMeanReversionAlertRule)
              .map((a) => {
                const sym = a.ticker.toUpperCase();
                const lookback = a.maLookbackDays || 20;
                return [`${sym}:${lookback}`, { sym, lookback }];
              })
          ).values()
        );
        const quotes: Record<string, Awaited<ReturnType<typeof api.getQuote>>> = {};
        const smas: Record<string, number> = {};
        await Promise.all([
          ...uniqueTickers.map(async (sym) => {
            try {
              const q = await api.getQuote(sym);
              if (q && Number.isFinite(q.price)) quotes[sym] = q;
            } catch {
              // Skip transient quote error
            }
          }),
          ...meanRevPairs.map(async ({ sym, lookback }) => {
            try {
              const bars = await api.getHistory(sym, Math.max(lookback + 15, 45));
              if (Array.isArray(bars) && bars.length > 0) {
                const slice = bars.slice(-lookback).map((b) => b.close).filter(Number.isFinite);
                if (slice.length > 0) {
                  const sma = slice.reduce((acc, v) => acc + v, 0) / slice.length;
                  if (sma > 0) smas[`${sym}:${lookback}`] = sma;
                }
              }
            } catch {
              // Skip transient history error
            }
          })
        ]);
        if (cancelled) return;

        const soundPrefs = readAlertSoundPreferences();
        const isMutedInProfile = user?.notifications?.muteSoundAlerts === true;
        const canPlaySound = soundPrefs.soundEnabled && !isMutedInProfile;
        const browserPermission = getBrowserNotificationPermission();
        const nowMs = Date.now();

        for (const alertRule of enabledPriceAlerts) {
          const sym = alertRule.ticker.toUpperCase();
          const quote = quotes[sym];
          if (!quote) continue;

          const evalRes = isMeanReversionAlertRule(alertRule)
            ? (() => {
                const lookback = alertRule.maLookbackDays || 20;
                const sma = smas[`${sym}:${lookback}`];
                return sma ? evaluateMeanReversionTrigger(alertRule, quote, sma) : { triggered: false, message: '', severity: 'Warning' as const };
              })()
            : evaluatePriceAlertTrigger(alertRule, quote);

          if (!evalRes.triggered) continue;

          const cooldownKey = isMeanReversionAlertRule(alertRule)
            ? `${alertRule.id}:${alertRule.maDeviationPct ?? alertRule.threshold ?? 4}:${alertRule.maLookbackDays || 20}`
            : `${alertRule.id}:${alertRule.threshold ?? alertRule.percentChangeThreshold ?? ''}`;
          if (!shouldTriggerWithCooldown(cooldownKey, nowMs, false)) continue;

          let soundPlayed = false;
          if (canPlaySound) {
            const chosenTone = alertRule.type === 'price_below' ? 'urgent' : soundPrefs.tone;
            const res = await playAlertSound(chosenTone, soundPrefs.volume);
            soundPlayed = res.played;
          }

          let desktopNotified = false;
          if (soundPrefs.desktopNotificationsEnabled && browserPermission === 'granted') {
            desktopNotified = dispatchBrowserNotification(
              isMeanReversionAlertRule(alertRule)
                ? `AlphaQuant Mean Reversion: ${alertRule.ticker}`
                : `AlphaQuant Price Alert: ${alertRule.ticker}`,
              evalRes.message,
              `alphaquant-alert-${alertRule.id}`
            );
          }

          recordTriggeredAlert({
            alertId: alertRule.id,
            ticker: alertRule.ticker,
            message: evalRes.message,
            severity: evalRes.severity,
            soundPlayed,
            desktopNotified
          });
        }
      } catch {
        // Silent background monitor resilience
      }
    };

    const initialTimer = setTimeout(checkBackgroundPriceAlerts, 3000);
    const interval = setInterval(checkBackgroundPriceAlerts, 30000);
    return () => {
      cancelled = true;
      clearTimeout(initialTimer);
      clearInterval(interval);
    };
  }, [isAuthenticated, activeTab, user?.notifications?.muteSoundAlerts]);

  // Ensure window never retains horizontal scroll displacement across tabs
  useEffect(() => {
    window.scrollTo({ left: 0, top: 0, behavior: 'instant' as ScrollBehavior });
  }, [activeTab]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center text-slate-600 dark:text-slate-400 font-mono text-xs transition-colors duration-200">
        <div className="flex items-center gap-3">
          <div className="w-2.5 h-2.5 rounded-full bg-cyan-500 animate-ping" />
          <span>Initializing AlphaQuant AI Quantitative Core...</span>
        </div>
      </div>
    );
  }

  // Universal Layout: Top Navbar (with theme toggle, brand, links & auth actions) is ALWAYS visible.
  // Home page is displayed first; other features (Dashboard, Watchlist, Portfolio, etc.) require Login or Sign Up.
  return (
    <div className={`${!isAuthenticated || activeTab === 'home' || isPublicLegalTab ? 'min-h-screen' : 'h-screen max-h-screen overflow-hidden'} bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col font-sans transition-colors duration-300`}>
      {/* Top Bar Navigation (Includes Dark Mode / Light Mode toggle and Auth triggers) */}
      <Navbar
        activeTab={activeTab}
        setActiveTab={handleTabChange}
        onSearchTicker={handleSelectTicker}
        onOpenAuth={handleOpenAuth}
        onOpenOptions={() => setOptionsModalOpen(true)}
        onOpenBacktest={() => setBacktestModalOpen(true)}
        onOpenBroker={() => setBrokerModalOpen(true)}
        onOpenSocial={() => setSocialModalOpen(true)}
        onOpenOptimizer={() => setOptimizerModalOpen(true)}
        onOpenTour={() => setTourModalOpen(true)}
      />

      {/* Main Viewport */}
      {isPublicLegalTab ? (
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto w-full pb-20">
          <LegalPage
            initialDoc={activeTab === 'legal-privacy' ? 'privacy' : 'terms'}
            onSwitchDoc={(doc) => setActiveTab(doc === 'privacy' ? 'legal-privacy' : 'legal-terms')}
            onBack={() => setActiveTab(isAuthenticated ? 'dashboard' : 'home')}
            isAuthenticated={isAuthenticated}
            onNavigateAccount={() => setActiveTab('account')}
          />
        </main>
      ) : !isAuthenticated || activeTab === 'home' ? (
        <div className="flex-1 flex flex-col">
          <LandingPage
            onEnterApp={() => {
              if (isAuthenticated) {
                setActiveTab('dashboard');
              } else {
                handleOpenAuth('login');
              }
            }}
            onOpenAuth={handleOpenAuth}
            onSelectFeature={handleTabChange}
            onOpenTour={() => setTourModalOpen(true)}
          />
        </div>
      ) : (
        <div className="flex-1 flex overflow-hidden h-[calc(100vh-57px)] w-full max-w-full">
          {/* Left Sidebar for Authenticated Workspace */}
          <Sidebar
            activeTab={activeTab}
            setActiveTab={handleTabChange}
            selectedTicker={selectedTicker}
            onOpenOptions={() => setOptionsModalOpen(true)}
            onOpenBacktest={() => setBacktestModalOpen(true)}
            onOpenBroker={() => setBrokerModalOpen(true)}
            onOpenSocial={() => setSocialModalOpen(true)}
            onOpenOptimizer={() => setOptimizerModalOpen(true)}
            onOpenTour={() => setTourModalOpen(true)}
            onOpenInvestorGuide={() => setGuideModalOpen(true)}
          />

          {/* Viewport Content Area */}
          <main className="flex-1 h-full overflow-y-auto overflow-x-hidden p-3 sm:p-5 lg:p-8 max-w-7xl mx-auto w-full pb-24 lg:pb-8 min-w-0 overscroll-contain">
            <div key={activeTab} className="w-full min-w-0 max-w-full">
              {activeTab === 'dashboard' && (
                <DashboardPage
                  selectedTicker={selectedTicker}
                  onChangeTicker={handleChangePreferredTicker}
                  onSelectTicker={handleSelectTicker}
                  onNavigate={handleTabChange}
                />
              )}

              {activeTab === 'analysis' && (
                <StockDetailPage
                  ticker={selectedTicker}
                  onOpenAddHolding={handleOpenAddHolding}
                  onSelectTicker={handleSelectTicker}
                />
              )}

              {activeTab === 'markets' && (
                <MarketsPage onSelectTicker={handleSelectTicker} />
              )}

              {activeTab === 'portfolio' && (
                <PortfolioPage
                  onSelectTicker={handleSelectTicker}
                  initialTickerToAdd={portfolioAddTicker}
                />
              )}

              {activeTab === 'watchlist' && (
                <WatchlistPage onSelectTicker={handleSelectTicker} />
              )}

              {activeTab === 'news' && (
                <NewsPage onSelectTicker={handleSelectTicker} />
              )}

              {activeTab === 'predictions' && (
                <StockDetailPage
                  ticker={selectedTicker}
                  onOpenAddHolding={handleOpenAddHolding}
                  onSelectTicker={handleSelectTicker}
                />
              )}

              {activeTab === 'performance' && <ModelPerformancePage />}

              {activeTab === 'drift' && <DriftMonitorPage />}

              {activeTab === 'alerts' && <AlertsPage />}

              {activeTab === 'account' && (
                <AccountPage
                  onNavigateLegal={(doc) => handleTabChange(doc === 'privacy' ? 'legal-privacy' : 'legal-terms')}
                />
              )}

              {activeTab === 'guide' && <InvestorGuidePage onSelectTicker={handleSelectTicker} />}
            </div>
          </main>

          {/* Mobile Bottom Quick-Access Bar (Screens < lg) */}
          <nav
            aria-label="Mobile Navigation"
            className="lg:hidden fixed bottom-0 left-0 right-0 z-30 bg-white/95 dark:bg-slate-950/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 flex items-center justify-around py-1.5 px-2 text-[10px] font-medium transition-colors"
          >
            <button
              onClick={() => handleTabChange('dashboard')}
              className={`flex flex-col items-center gap-0.5 px-2 py-1 rounded-md transition-colors ${
                activeTab === 'dashboard'
                  ? 'text-cyan-600 dark:text-cyan-400 font-bold'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <LayoutDashboard className="w-4 h-4" />
              <span>Dashboard</span>
            </button>

            <button
              onClick={() => handleTabChange('analysis')}
              className={`flex flex-col items-center gap-0.5 px-2 py-1 rounded-md transition-colors ${
                activeTab === 'analysis'
                  ? 'text-cyan-600 dark:text-cyan-400 font-bold'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <LineChart className="w-4 h-4" />
              <span>Analysis</span>
            </button>

            <button
              onClick={() => handleTabChange('portfolio')}
              className={`flex flex-col items-center gap-0.5 px-2 py-1 rounded-md transition-colors ${
                activeTab === 'portfolio'
                  ? 'text-cyan-600 dark:text-cyan-400 font-bold'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Briefcase className="w-4 h-4" />
              <span>Portfolio</span>
            </button>

            <button
              onClick={() => handleTabChange('watchlist')}
              className={`flex flex-col items-center gap-0.5 px-2 py-1 rounded-md transition-colors ${
                activeTab === 'watchlist'
                  ? 'text-cyan-600 dark:text-cyan-400 font-bold'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <BookmarkCheck className="w-4 h-4" />
              <span>Watchlist</span>
            </button>

            <button
              onClick={() => handleTabChange('performance')}
              className={`flex flex-col items-center gap-0.5 px-2 py-1 rounded-md transition-colors ${
                activeTab === 'performance'
                  ? 'text-cyan-600 dark:text-cyan-400 font-bold'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <BarChart3 className="w-4 h-4" />
              <span>Metrics</span>
            </button>

            <button
              onClick={() => handleTabChange('account')}
              className={`flex flex-col items-center gap-0.5 px-2 py-1 rounded-md transition-colors ${
                activeTab === 'account'
                  ? 'text-cyan-600 dark:text-cyan-400 font-bold'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <User className="w-4 h-4" />
              <span>Profile</span>
            </button>
          </nav>
        </div>
      )}

      {/* Institutional Derivatives: Options Chains & Black-Scholes Greeks Modal */}
      <OptionsAnalyticsModal
        isOpen={optionsModalOpen}
        onClose={() => setOptionsModalOpen(false)}
        initialTicker={selectedTicker}
      />

      {/* Automated Backtesting Engine Modal */}
      <AutomatedBacktestingModal
        isOpen={backtestModalOpen}
        onClose={() => setBacktestModalOpen(false)}
        defaultTicker={selectedTicker}
      />

      {/* Direct Broker Router (Alpaca Paper Trading) Modal */}
      <BrokerRouterModal
        isOpen={brokerModalOpen}
        onClose={() => setBrokerModalOpen(false)}
        defaultTicker={selectedTicker}
        onOrderSuccess={() => {
          setActiveTab('portfolio');
        }}
      />

      {/* Social Sentiment & Verified Copy-Trade Feeds Modal */}
      <SocialCopyTradeModal
        isOpen={socialModalOpen}
        onClose={() => setSocialModalOpen(false)}
        onPortfolioSynced={() => {
          setActiveTab('portfolio');
        }}
      />

      {/* AI Portfolio Optimizer & Sync Modal */}
      <AIPortfolioOptimizerModal
        isOpen={optimizerModalOpen}
        onClose={() => setOptimizerModalOpen(false)}
        onSyncComplete={() => {
          setActiveTab('portfolio');
        }}
      />

      {/* 12-Step Guided Product Tour Walkthrough */}
      <ProductTourModal
        isOpen={tourModalOpen}
        onClose={() => setTourModalOpen(false)}
        onAction={handleTourAction}
        onNavigate={handleTabChange}
        activeTab={activeTab}
      />

      {/* Beginner Investor Guide & Stock Ideas Modal */}
      <NewInvestorGuideModal
        isOpen={guideModalOpen}
        onClose={() => setGuideModalOpen(false)}
        onSelectTicker={handleSelectTicker}
        onOpenFullPage={() => {
          setGuideModalOpen(false);
          handleTabChange('guide');
        }}
      />

      {/* Global Auth Modal */}
      <AuthModal
        isOpen={authModalOpen}
        onClose={() => {
          setAuthModalOpen(false);
          setAuthTokenFromUrl('');
        }}
        defaultMode={authMode}
        initialToken={authTokenFromUrl}
      />

      {/* Cookie / Privacy Consent Banner */}
      <CookieConsentBanner
        onOpenLegal={(doc) => handleTabChange(doc === 'privacy' ? 'legal-privacy' : 'legal-terms')}
      />

      {/* Floating AlphaBot Copilot Quantitative Chat Assistant */}
      <CustomerChatbot
        onNavigate={handleTabChange}
        onOpenAuth={handleOpenAuth}
        isAuthenticated={isAuthenticated}
        userName={user?.name}
        onOpenTour={() => setTourModalOpen(true)}
        onOpenOptions={() => setOptionsModalOpen(true)}
        onOpenBacktest={() => setBacktestModalOpen(true)}
        onOpenBroker={() => setBrokerModalOpen(true)}
        onOpenSocial={() => setSocialModalOpen(true)}
        onOpenOptimizer={() => setOptimizerModalOpen(true)}
      />
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <FxProvider>
        <AppContent />
      </FxProvider>
    </AuthProvider>
  );
}
