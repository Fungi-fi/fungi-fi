"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  connectWallet,
  DEV_WALLET_KEY,
  detectWallets,
  fetchConfig,
  fetchSummary,
  isWalletEnabled,
  runTransaction,
  topUpDevWallet,
  type ConnectedWallet,
  type InstalledWallet,
  type TxStage,
} from "@/lib/cardano/browser";
import type { ConfigResponse, SummaryResponse, TxAction, TxParams } from "@/lib/cardano/types";
import type { VaultId } from "@/lib/vaults";

const WALLET_KEY = "fungi-fi:wallet";
const LOG_KEY = "fungi-fi:log";

/** How often to look again while something is expected to change. */
const ORDER_POLL_MS = 10_000;
/** How long to look after a transaction: on a public network, blocks can be minutes apart. */
const WATCH_SUBMITTED_MS = 5 * 60_000;
/** How long to look after the last order is gone: its result may reach the wallet later. */
const WATCH_FILLED_MS = 2 * 60_000;

const DEV_WALLET: InstalledWallet = { key: DEV_WALLET_KEY, name: "Devnet wallet" };

export interface ActivityEntry {
  id: string;
  /** Which vault. Entries from before there were several have none: they're the balanced one's. */
  vault?: VaultId;
  action: TxAction;
  /** Lovelace for a deposit, shares (or "all") for a withdrawal, the number of orders for a cancel. */
  amount: string;
  fee: string;
  txHash: string;
  at: number;
}

interface WalletState {
  /** The server's network; null until it has answered. */
  config: ConfigResponse | null;
  installed: InstalledWallet[];
  wallet: ConnectedWallet | null;
  walletName: string | null;
  summary: SummaryResponse | null;
  connecting: boolean;
  refreshing: boolean;
  error: string | null;
  activity: ActivityEntry[];
  /** Which vault's action is mid-transaction, and at what stage. One at a time: they share the wallet. */
  pending: { vault: VaultId; action: TxAction; stage: TxStage } | null;
  /** The header's wallet picker; cards open it from their connect button. */
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  connect: (key: string) => Promise<void>;
  disconnect: () => void;
  refresh: () => Promise<void>;
  clearError: () => void;
  deposit: (vault: VaultId, lovelace: bigint) => Promise<string | null>;
  withdraw: (vault: VaultId, shares: bigint | "all") => Promise<string | null>;
  cancel: (vault: VaultId, refs: string[]) => Promise<string | null>;
  /** Devnet only: ask the faucet for Ada for the dev wallet. */
  topUp: (ada: number) => Promise<boolean>;
}

const WalletContext = createContext<WalletState | null>(null);

export function useWallet(): WalletState {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useWallet must be used inside <WalletProvider>");
  return ctx;
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<ConfigResponse | null>(null);
  const [extensions, setExtensions] = useState<InstalledWallet[]>([]);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [pending, setPending] = useState<WalletState["pending"]>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const refreshTimers = useRef<number[]>([]);
  /** Look again regularly until then (a time in ms). */
  const watchUntil = useRef(0);

  useEffect(() => {
    fetchConfig()
      .then(setConfig)
      .catch((e: Error) => setError(e.message));
  }, []);

  // On the devnet only the dev wallet can connect; elsewhere, only browser extensions.
  const installed = useMemo(() => {
    if (!config) return [];
    return config.network === "devnet" ? (config.devWallet ? [DEV_WALLET] : []) : extensions;
  }, [config, extensions]);

  // Extensions inject window.cardano asynchronously; look a few times.
  useEffect(() => {
    let tries = 0;
    const scan = () => setExtensions(detectWallets());
    const first = window.setTimeout(() => {
      scan();
      try {
        const saved = localStorage.getItem(LOG_KEY);
        if (saved) setActivity(JSON.parse(saved) as ActivityEntry[]);
      } catch {
        /* ignore a corrupt log */
      }
    }, 0);
    const id = window.setInterval(() => {
      scan();
      if (++tries >= 6) window.clearInterval(id);
    }, 500);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, []);

  const refreshFor = useCallback(async (w: ConnectedWallet) => {
    setRefreshing(true);
    try {
      const next = await fetchSummary(w);
      setSummary(next);
      if (Object.values(next.vaults).some((v) => v.orders.length > 0)) watchUntil.current = Math.max(watchUntil.current, Date.now() + WATCH_FILLED_MS);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  }, []);

  const connect = useCallback(
    async (key: string) => {
      if (!config) return;
      setConnecting(true);
      setError(null);
      try {
        const w = await connectWallet(key, config);
        setWallet(w);
        setSummary(null);
        setPickerOpen(false);
        localStorage.setItem(WALLET_KEY, key);
        await refreshFor(w);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setConnecting(false);
      }
    },
    [config, refreshFor],
  );

  // Quietly reconnect a wallet the user already approved for this site.
  useEffect(() => {
    const key = localStorage.getItem(WALLET_KEY);
    if (!key || wallet || connecting || !installed.some((w) => w.key === key)) return;
    let cancelled = false;
    isWalletEnabled(key).then((enabled) => {
      if (enabled && !cancelled) void connect(key);
    });
    return () => {
      cancelled = true;
    };
  }, [installed, wallet, connecting, connect]);

  useEffect(() => () => refreshTimers.current.forEach((t) => window.clearTimeout(t)), []);

  // Look again regularly after a transaction, until it's in a block, and while an order
  // waits for the manager's `settle`: it's filled when it leaves the order address and the
  // shares (or the Ada) reach the wallet.
  useEffect(() => {
    if (!wallet) return;
    const id = window.setInterval(() => {
      if (Date.now() < watchUntil.current) void refreshFor(wallet);
    }, ORDER_POLL_MS);
    return () => window.clearInterval(id);
  }, [wallet, refreshFor]);

  const disconnect = useCallback(() => {
    localStorage.removeItem(WALLET_KEY);
    setWallet(null);
    setSummary(null);
    setError(null);
  }, []);

  const refresh = useCallback(async () => {
    if (wallet) await refreshFor(wallet);
  }, [wallet, refreshFor]);

  const run = useCallback(
    async (vault: VaultId, amount: string, params: TxParams): Promise<string | null> => {
      if (!wallet) {
        setError("Connect a wallet first.");
        return null;
      }
      const { action } = params;
      setError(null);
      setPending({ vault, action, stage: "building" });
      try {
        const { txHash, fee } = await runTransaction(wallet, vault, params, (stage) =>
          setPending({ vault, action, stage }),
        );
        const entry: ActivityEntry = { id: txHash, vault, action, amount, fee, txHash, at: Date.now() };
        setActivity((prev) => {
          const next = [entry, ...prev].slice(0, 25);
          localStorage.setItem(LOG_KEY, JSON.stringify(next));
          return next;
        });
        // The devnet shows it within seconds; elsewhere the interval above finds it.
        watchUntil.current = Date.now() + WATCH_SUBMITTED_MS;
        refreshTimers.current.push(window.setTimeout(() => void refreshFor(wallet), 3_000));
        return txHash;
      } catch (e) {
        setError((e as Error).message);
        return null;
      } finally {
        setPending(null);
      }
    },
    [wallet, refreshFor],
  );

  const topUp = useCallback(
    async (ada: number) => {
      try {
        await topUpDevWallet(ada);
        if (wallet) refreshTimers.current.push(window.setTimeout(() => void refreshFor(wallet), 2_000));
        return true;
      } catch (e) {
        setError((e as Error).message);
        return false;
      }
    },
    [wallet, refreshFor],
  );

  const value = useMemo<WalletState>(
    () => ({
      config,
      installed,
      wallet,
      walletName: wallet ? (installed.find((w) => w.key === wallet.key)?.name ?? wallet.key) : null,
      summary,
      connecting,
      refreshing,
      error,
      activity,
      pending,
      pickerOpen,
      setPickerOpen,
      connect,
      disconnect,
      refresh,
      clearError: () => setError(null),
      deposit: (vault, lovelace) =>
        run(vault, lovelace.toString(), { action: "deposit", lovelace: lovelace.toString() }),
      withdraw: (vault, shares) => {
        const amount = shares === "all" ? "all" : shares.toString();
        return run(vault, amount, { action: "withdraw", shares: amount });
      },
      cancel: (vault, refs) => run(vault, String(refs.length), { action: "cancel", refs }),
      topUp,
    }),
    [
      config,
      installed,
      wallet,
      summary,
      connecting,
      refreshing,
      error,
      activity,
      pending,
      pickerOpen,
      connect,
      disconnect,
      refresh,
      run,
      topUp,
    ],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}
