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
  detectWallets,
  fetchSummary,
  isWalletEnabled,
  runTransaction,
  type ConnectedWallet,
  type InstalledWallet,
  type TxStage,
} from "@/lib/cardano/browser";
import type { SummaryResponse, TxAction, TxParams } from "@/lib/cardano/types";

const WALLET_KEY = "chanterelle:wallet";
const LOG_KEY = "chanterelle:log";

export interface ActivityEntry {
  id: string;
  action: TxAction;
  /** Lovelace, or "all" for a full harvest. */
  amount: string;
  fee: string;
  txHash: string;
  at: number;
  vaultId?: string;
}

interface WalletState {
  installed: InstalledWallet[];
  wallet: ConnectedWallet | null;
  walletName: string | null;
  summary: SummaryResponse | null;
  connecting: boolean;
  refreshing: boolean;
  error: string | null;
  activity: ActivityEntry[];
  /** Which action (and vault) is mid-transaction, and at what stage. */
  pending: { action: TxAction; vaultId?: string; stage: TxStage } | null;
  /** The header's wallet picker; cards open it from their connect button. */
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  connect: (key: string) => Promise<void>;
  disconnect: () => void;
  refresh: () => Promise<void>;
  clearError: () => void;
  send: (recipient: string, lovelace: bigint) => Promise<string | null>;
  deposit: (vaultId: string, lovelace: bigint) => Promise<string | null>;
  withdraw: (vaultId: string, lovelace: bigint | "all") => Promise<string | null>;
}

const WalletContext = createContext<WalletState | null>(null);

export function useWallet(): WalletState {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error("useWallet must be used inside <WalletProvider>");
  return ctx;
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [installed, setInstalled] = useState<InstalledWallet[]>([]);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [pending, setPending] = useState<WalletState["pending"]>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const refreshTimers = useRef<number[]>([]);

  // Extensions inject window.cardano asynchronously; look a few times.
  useEffect(() => {
    let tries = 0;
    const scan = () => setInstalled(detectWallets());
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
      setSummary(await fetchSummary(w));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  }, []);

  const connect = useCallback(
    async (key: string) => {
      setConnecting(true);
      setError(null);
      try {
        const w = await connectWallet(key);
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
    [refreshFor],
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
    async (amount: string, params: TxParams): Promise<string | null> => {
      if (!wallet) {
        setError("Connect a wallet first.");
        return null;
      }
      const { action } = params;
      const vaultId = "vaultId" in params ? params.vaultId : undefined;
      setError(null);
      setPending({ action, vaultId, stage: "building" });
      try {
        const { txHash, fee } = await runTransaction(wallet, params, (stage) =>
          setPending({ action, vaultId, stage }),
        );
        const entry: ActivityEntry = { id: txHash, action, amount, fee, txHash, at: Date.now(), vaultId };
        setActivity((prev) => {
          const next = [entry, ...prev].slice(0, 25);
          localStorage.setItem(LOG_KEY, JSON.stringify(next));
          return next;
        });
        // Chain indexers lag a little behind submission; refresh a few times.
        refreshTimers.current.push(
          ...[4_000, 20_000, 45_000].map((ms) => window.setTimeout(() => void refreshFor(wallet), ms)),
        );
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

  const value = useMemo<WalletState>(
    () => ({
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
      send: (recipient, lovelace) =>
        run(lovelace.toString(), { action: "send", recipient, lovelace: lovelace.toString() }),
      deposit: (vaultId, lovelace) =>
        run(lovelace.toString(), { action: "deposit", vaultId, lovelace: lovelace.toString() }),
      withdraw: (vaultId, lovelace) => {
        const amount = lovelace === "all" ? "all" : lovelace.toString();
        return run(amount, { action: "withdraw", vaultId, lovelace: amount });
      },
    }),
    [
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
    ],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}
