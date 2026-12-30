import { useEffect, useState } from "react";
import { Play } from "lucide-react";
import type {
  PostType,
  TabCompletionResponse,
  TabTelemetryStats,
  WorkspaceSettings,
} from "../../../../shared/types.ts";
import { apiGetTrajectoryStats, apiStreamTabCompletion } from "../../api.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs.tsx";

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
  const [testResult, setTestResult] = useState<TabCompletionResponse | null>(
    null,
  );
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
          <div className="rounded-[8px] bg-surface-sidebar px-3.5 py-3">
            <div className="text-[11px] text-ink-secondary">Captured events</div>
            <div className="mt-0.5 text-[20px] font-semibold tabular-nums text-ink">
              {stats.totalEvents}
            </div>
          </div>
          <div className="rounded-[8px] bg-surface-sidebar px-3.5 py-3">
            <div className="text-[11px] text-ink-secondary">Accept rate</div>
            <div className="mt-0.5 text-[20px] font-semibold tabular-nums text-ink">
              {stats.acceptRate}%
            </div>
          </div>
          <div className="rounded-[8px] bg-surface-sidebar px-3.5 py-3">
            <div className="text-[11px] text-ink-secondary">Avg latency</div>
            <div className="mt-0.5 text-[20px] font-semibold tabular-nums text-ink">
              {stats.avgLatencyMs}ms
            </div>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[12px] font-medium text-ink">
            Test Tab Completion{" "}
            <span className="font-normal text-ink-muted">
              (uses current unsaved draft without saving)
            </span>
          </div>
          <Tabs
            value={postType}
            onValueChange={(v) => setPostType(v as PostType)}
          >
            <TabsList>
              <TabsTrigger value="long-form" className="py-0.5 text-[11.5px]">
                Long-form
              </TabsTrigger>
              <TabsTrigger value="short-form" className="py-0.5 text-[11.5px]">
                Short-form
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex gap-2">
          <Input
            inputSize="lg"
            value={testPrefix}
            onChange={(e) => setTestPrefix(e.target.value)}
            className="min-w-0 flex-1"
          />
          <Button
            variant="primary"
            size="md"
            disabled={testing}
            onClick={() => void handleTestTab()}
          >
            <Play className="h-3.5 w-3.5" />
            {testing ? "Testing…" : "Run"}
          </Button>
        </div>

        {testResult && (
          <div className="rounded-[8px] bg-surface-sidebar p-3 text-[13px]">
            <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] text-ink-secondary">
              <span>{testResult.model}</span>
              <span>
                {testResult.latencyMs}ms
                {testResult.cachedInputTokens
                  ? ` · ${testResult.cachedInputTokens} cached tok`
                  : ""}
              </span>
            </div>
            {testResult.skippedReason ? (
              <span className="text-ink-secondary">
                Skipped: {testResult.skippedReason}
              </span>
            ) : (
              <span className="text-ink">
                {testResult.suggestion || "(empty suggestion)"}
              </span>
            )}
          </div>
        )}
        {testError && <p className="text-[12px] text-danger-solid">{testError}</p>}
      </div>
    </div>
  );
}
