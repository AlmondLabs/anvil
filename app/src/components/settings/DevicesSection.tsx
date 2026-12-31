import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  Laptop,
  Loader2,
  RefreshCw,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import type {
  PeerSummary,
  PeersStatusResponse,
} from "../../../../shared/types.ts";
import {
  apiCancelPeerPairing,
  apiGetPeersStatus,
  apiJoinPeer,
  apiStartPeerPairing,
  apiTriggerPeerSync,
  apiUnpairPeer,
} from "../../api.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";

const DEFAULT_PEER_PORT = 42426;

function formatPairingCode(code: string): string {
  const digits = code.replace(/\D/g, "");
  if (digits.length !== 6) return code;
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

function formatRemaining(expiresAt: string, nowMs: number): string {
  const remainingSec = Math.max(
    0,
    Math.ceil((Date.parse(expiresAt) - nowMs) / 1000),
  );
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatLastSeen(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Unknown";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ms).toLocaleDateString();
}

export function DevicesSection() {
  const [status, setStatus] = useState<PeersStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [pairTab, setPairTab] = useState<"show" | "enter">("show");
  const [startingCode, setStartingCode] = useState(false);
  const [cancelingCode, setCancelingCode] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"code" | "addr" | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [joinHost, setJoinHost] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const [pendingUnpair, setPendingUnpair] = useState<PeerSummary | null>(null);
  const [unpairingId, setUnpairingId] = useState<string | null>(null);
  const [syncingNow, setSyncingNow] = useState(false);

  const loadStatus = useCallback(async (force = false) => {
    if (force) setRefreshing(true);
    try {
      const next = await apiGetPeersStatus(force);
      setStatus(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      if (force) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
    const poll = setInterval(() => {
      void loadStatus(false);
    }, 4_000);
    return () => clearInterval(poll);
  }, [loadStatus]);

  useEffect(() => {
    if (!status?.activeCode) return;
    const tick = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, [status?.activeCode]);

  const handleStartPairing = async () => {
    setStartingCode(true);
    setError(null);
    try {
      await apiStartPeerPairing();
      await loadStatus(false);
      setNowMs(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingCode(false);
    }
  };

  const handleCancelPairing = async () => {
    setCancelingCode(true);
    try {
      await apiCancelPeerPairing();
      await loadStatus(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelingCode(false);
    }
  };

  const handleJoin = async () => {
    setJoining(true);
    setJoinError(null);
    try {
      await apiJoinPeer(joinHost.trim(), joinCode.trim());
      setJoinHost("");
      setJoinCode("");
      await loadStatus(false);
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : String(err));
    } finally {
      setJoining(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncingNow(true);
    try {
      await apiTriggerPeerSync();
      await loadStatus(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingNow(false);
    }
  };

  const handleConfirmUnpair = async () => {
    if (!pendingUnpair) return;
    const target = pendingUnpair;
    setUnpairingId(target.macId);
    setPendingUnpair(null);
    try {
      await apiUnpairPeer(target.macId);
      await loadStatus(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnpairingId(null);
    }
  };

  const copyText = async (value: string, key: "code" | "addr") => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  if (loading && !status) {
    return (
      <div className="flex items-center gap-2 py-8 text-[12.5px] text-ink-muted">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Checking Tailscale status…
      </div>
    );
  }

  const ts = status?.tailscale;
  const selfPort = status?.self.port ?? DEFAULT_PEER_PORT;
  const onlineTailnetDevices = (ts?.devices ?? []).filter((d) => d.online);
  const activeCode = status?.activeCode ?? null;
  const activeAddress = activeCode
    ? `${activeCode.host}:${activeCode.port}`
    : null;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <p className="text-[12.5px] leading-relaxed text-ink-secondary">
          Pair your Macs over Tailscale to sync documents, research notes, and
          assets directly—no cloud server required. Each chat stays owned by one
          Mac until you move it.
        </p>
      </div>

      {/* Tailscale Status */}
      <section className="space-y-2.5 rounded-[10px] border border-[rgba(55,53,47,0.1)] bg-surface-subtle/40 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] bg-white ring-1 ring-[rgba(55,53,47,0.08)]">
              {ts?.running ? (
                <Wifi className="h-3.5 w-3.5 text-success" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 text-ink-muted" />
              )}
            </div>
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-ink">
                  Tailscale
                </span>
                {ts?.running ? (
                  <Badge tone="success">Connected</Badge>
                ) : ts?.installed ? (
                  <Badge tone="warning">Disconnected</Badge>
                ) : (
                  <Badge tone="neutral">Not installed</Badge>
                )}
              </div>
              {ts?.running ? (
                <div className="text-[11.5px] text-ink-secondary">
                  {status?.self.name}
                  {ts.dnsName ? (
                    <span className="text-ink-muted"> · {ts.dnsName}</span>
                  ) : null}
                  {ts.ip ? (
                    <span className="font-mono text-[11px] text-ink-muted">
                      {" "}
                      ({ts.ip})
                    </span>
                  ) : null}
                </div>
              ) : ts?.installed ? (
                <p className="text-[11.5px] text-ink-muted">
                  Open Tailscale and connect to your tailnet to pair Macs.
                  {ts.error ? ` (${ts.error})` : ""}
                </p>
              ) : (
                <p className="text-[11.5px] text-ink-muted">
                  Install Tailscale on each Mac and sign in to the same tailnet.
                </p>
              )}
            </div>
          </div>

          <Button
            variant="secondary"
            size="xs"
            disabled={refreshing}
            onClick={() => void loadStatus(true)}
          >
            <RefreshCw
              className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
        </div>

        {(error || status?.peerError) && (
          <div className="rounded-[7px] bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
            {error || status?.peerError}
          </div>
        )}
      </section>

      {/* Pair another Mac */}
      <section className="space-y-3 rounded-[10px] border border-[rgba(55,53,47,0.1)] bg-white p-4">
        <div className="text-[13px] font-medium text-ink">Pair another Mac</div>

        <Tabs
          value={pairTab}
          onValueChange={(v) => setPairTab(v as "show" | "enter")}
        >
          <TabsList>
            <TabsTrigger value="show">Show code on this Mac</TabsTrigger>
            <TabsTrigger value="enter">Enter code from another Mac</TabsTrigger>
          </TabsList>

          <TabsContent value="show" className="pt-3">
            {activeCode && activeAddress ? (
              <div className="space-y-3 rounded-[8px] border border-[rgba(55,53,47,0.1)] bg-surface-subtle/50 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-ink-muted">
                      Pairing code (expires in{" "}
                      {formatRemaining(activeCode.expiresAt, nowMs)})
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[22px] font-semibold tracking-[0.14em] text-ink">
                        {formatPairingCode(activeCode.code)}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Copy pairing code"
                        onClick={() => void copyText(activeCode.code, "code")}
                      >
                        {copiedKey === "code" ? (
                          <Check className="h-3.5 w-3.5 text-success" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </div>
                  </div>

                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={cancelingCode}
                    onClick={() => void handleCancelPairing()}
                  >
                    Cancel
                  </Button>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[rgba(55,53,47,0.08)] pt-2.5 text-[11.5px]">
                  <div className="min-w-0 truncate text-ink-secondary">
                    Peer address:{" "}
                    <span className="font-mono text-[11px] text-ink">
                      {activeAddress}
                    </span>
                  </div>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => void copyText(activeAddress, "addr")}
                  >
                    {copiedKey === "addr" ? (
                      <>
                        <Check className="h-3 w-3 text-success" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        Copy
                      </>
                    )}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-4">
                <p className="text-[12px] text-ink-muted">
                  Generate a one-time 6-digit code and enter it on your other
                  Mac inside Settings → Connections → Devices.
                </p>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={startingCode || !ts?.running}
                  onClick={() => void handleStartPairing()}
                >
                  {startingCode ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : null}
                  Generate code
                </Button>
              </div>
            )}
          </TabsContent>

          <TabsContent value="enter" className="space-y-3 pt-3">
            {onlineTailnetDevices.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-ink-muted">
                  Online on your tailnet
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {onlineTailnetDevices.map((device) => {
                    const target = `${device.address}:${selfPort}`;
                    const selected = joinHost.trim() === target;
                    return (
                      <button
                        key={device.address}
                        type="button"
                        onClick={() => setJoinHost(target)}
                        className={`inline-flex items-center gap-1.5 rounded-[6px] border px-2.5 py-1 text-[11.5px] transition-colors ${
                          selected
                            ? "border-accent bg-accent-soft text-accent-hover"
                            : "border-[rgba(55,53,47,0.12)] bg-white text-ink-secondary hover:bg-surface-subtle hover:text-ink"
                        }`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-success" />
                        <span>{device.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_140px]">
              <div className="space-y-1">
                <label
                  htmlFor="peer-join-host"
                  className="text-[11px] font-medium text-ink-muted"
                >
                  Peer address
                </label>
                <Input
                  id="peer-join-host"
                  value={joinHost}
                  onChange={(e) => setJoinHost(e.target.value)}
                  placeholder={`macbook.tailnet.ts.net:${selfPort}`}
                  className="font-mono text-[12px]"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="peer-join-code"
                  className="text-[11px] font-medium text-ink-muted"
                >
                  6-digit code
                </label>
                <Input
                  id="peer-join-code"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  placeholder="123 456"
                  inputMode="numeric"
                  className="font-mono text-[12px] tracking-[0.08em]"
                />
              </div>
            </div>

            {joinError && (
              <div className="rounded-[7px] bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
                {joinError}
              </div>
            )}

            <div className="flex justify-end">
              <Button
                variant="primary"
                size="sm"
                disabled={
                  joining ||
                  !ts?.running ||
                  !joinHost.trim() ||
                  joinCode.replace(/\D/g, "").length !== 6
                }
                onClick={() => void handleJoin()}
              >
                {joining ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                Pair Mac
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </section>

      {/* Paired Macs */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-[12px] font-semibold text-ink">Paired Macs</h3>
          <div className="flex items-center gap-2">
            {status?.peers.some((p) => p.reachable) && (
              <Button
                variant="secondary"
                size="xs"
                disabled={syncingNow}
                onClick={() => void handleSyncNow()}
              >
                <RefreshCw
                  className={`h-3 w-3 ${syncingNow ? "animate-spin" : ""}`}
                />
                Sync now
              </Button>
            )}
            <span className="text-[11px] text-ink-muted">
              {status?.peers.length ?? 0} paired
            </span>
          </div>
        </div>

        {!status || status.peers.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-[rgba(55,53,47,0.14)] px-4 py-6 text-center text-[12px] text-ink-muted">
            No paired Macs yet. Pair another Mac on your tailnet to get started.
          </div>
        ) : (
          <div className="divide-y divide-[rgba(55,53,47,0.08)] rounded-[10px] border border-[rgba(55,53,47,0.1)] bg-white">
            {status.peers.map((peer) => (
              <div
                key={peer.macId}
                className="flex items-center justify-between gap-3 px-4 py-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[7px] bg-surface-subtle text-ink-secondary">
                    <Laptop className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-ink">
                        {peer.name}
                      </span>
                      {peer.outdated ? (
                        <Badge tone="warning">Outdated</Badge>
                      ) : peer.reachable ? (
                        <Badge tone="success">Online</Badge>
                      ) : (
                        <Badge tone="neutral">Offline</Badge>
                      )}
                    </div>
                    <div className="truncate font-mono text-[11px] text-ink-muted">
                      {peer.host} · Last seen {formatLastSeen(peer.lastSeenAt)}
                    </div>
                  </div>
                </div>

                <Button
                  variant="dangerGhost"
                  size="xs"
                  disabled={unpairingId === peer.macId}
                  onClick={() => setPendingUnpair(peer)}
                >
                  <Trash2 className="h-3 w-3" />
                  Unpair
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>

      <AlertDialog
        open={pendingUnpair !== null}
        onOpenChange={(open) => {
          if (!open) setPendingUnpair(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Unpair {pendingUnpair?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the saved trust token between this Mac and{" "}
              {pendingUnpair?.name}. Local drafts and chats on both Macs will be
              kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={() => void handleConfirmUnpair()}
            >
              Unpair
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
