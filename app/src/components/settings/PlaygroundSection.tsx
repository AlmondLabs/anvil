import { useEffect, useState } from "react";
import { Play } from "lucide-react";
import type {
  PostType,
  TabCompletionResponse,
  TabTelemetryStats,
  WorkspaceSettings,
} from "../../../../shared/types.ts";
import { apiGetTrajectoryStats, apiStreamTabCompletion } from "../../api.ts";

interface PlaygroundSectionProps {
  draft: WorkspaceSettings;
}

export function PlaygroundSection({ draft }: PlaygroundSectionProps) {
  const [postType, setPostType] = useState<PostType>("long-form");
  const [stats, setStats] = useState<TabTelemetryStats | null>(null);
  const [testPrefix, setTestPrefix] = useState(
    "Most AI writing tools optimize for generating a whole draft, which pulls writers out of ",
  );
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TabCompletionResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    void apiGetTrajectoryStats()
      .then(setStats)
      .catch(() => {});
  }, []);

  const handleTestTab = async () => {
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const controller = new AbortController();
      const res = await apiStreamTabCompletion(
        {
          postId: "__playground__",
          postType,
          docMarkdown: testPrefix,
          prefix: testPrefix,
          suffix: "",
          cursorOffset: testPrefix.length,
          contextPack: "",
          recentChatTurns: [],
          recentEdits: [],
          cadence: "standard",
          overrideSettings: draft,
        },
        (partial) =>
          setTestResult({
            suggestion: partial,
            provider: draft.inlineModel.provider,
            model: draft.inlineModel.model,
            latencyMs: 0,
          }),
        controller.signal,
      );
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-5">
      {stats && (
        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-[8px] bg-[#f8f8f7] px-3.5 py-3">
            <div className="text-[11px] text-[#6f6e69]">Captured events</div>
            <div className="mt-0.5 text-[20px] font-semibold tabular-nums text-[#37352f]">
              {stats.totalEvents}
            </div>
          </div>
          <div className="rounded-[8px] bg-[#f8f8f7] px-3.5 py-3">
            <div className="text-[11px] text-[#6f6e69]">Accept rate</div>
            <div className="mt-0.5 text-[20px] font-semibold tabular-nums text-[#37352f]">
              {stats.acceptRate}%
            </div>
          </div>
          <div className="rounded-[8px] bg-[#f8f8f7] px-3.5 py-3">
            <div className="text-[11px] text-[#6f6e69]">Avg latency</div>
            <div className="mt-0.5 text-[20px] font-semibold tabular-nums text-[#37352f]">
              {stats.avgLatencyMs}ms
            </div>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[12px] font-medium text-[#37352f]">
            Test Tab Completion{" "}
            <span className="font-normal text-[#9b9a97]">
              (uses current unsaved draft without saving)
            </span>
          </div>
          <div className="inline-flex rounded-[7px] bg-[#f7f6f3] p-0.5">
            {(["long-form", "short-form"] as const).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setPostType(type)}
                className={`rounded-[5px] px-2.5 py-0.5 text-[11.5px] font-medium transition-colors ${
                  postType === type
                    ? "bg-white text-[#37352f] shadow-[0_1px_2px_rgba(15,15,15,0.08)]"
                    : "text-[#6f6e69] hover:text-[#37352f]"
                }`}
              >
                {type === "long-form" ? "Long-form" : "Short-form"}
              </button>
            ))}
          </div>
        </div>

        <div className="flex gap-2">
          <input
            type="text"
            value={testPrefix}
            onChange={(e) => setTestPrefix(e.target.value)}
            className="min-w-0 flex-1 rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-3 py-2 text-[13px] text-[#37352f] outline-none focus:border-[#2383e2]"
          />
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestTab()}
            className="flex shrink-0 items-center gap-1.5 rounded-[6px] bg-[#2383e2] px-3.5 py-2 text-[12.5px] font-medium text-white hover:bg-[#1b6ec2] disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            {testing ? "Testing…" : "Run"}
          </button>
        </div>

        {testResult && (
          <div className="rounded-[8px] bg-[#f8f8f7] p-3 text-[13px]">
            <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] text-[#6f6e69]">
              <span>{testResult.model}</span>
              <span>
                {testResult.latencyMs}ms
                {testResult.cachedInputTokens
                  ? ` · ${testResult.cachedInputTokens} cached tok`
                  : ""}
              </span>
            </div>
            {testResult.skippedReason ? (
              <span className="text-[#6f6e69]">
                Skipped: {testResult.skippedReason}
              </span>
            ) : (
              <span className="text-[#37352f]">
                {testResult.suggestion || "(empty suggestion)"}
              </span>
            )}
          </div>
        )}
        {testError && <p className="text-[12px] text-[#d44c47]">{testError}</p>}
      </div>
    </div>
  );
}
