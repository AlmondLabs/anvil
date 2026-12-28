import type { PostType, VoiceProfile } from "../../../../shared/types.ts";

interface PromptsSectionProps {
  coreTabPrompt: string;
  onChangePrompt: (value: string) => void;
}

export function PromptsSection({
  coreTabPrompt,
  onChangePrompt,
}: PromptsSectionProps) {
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-[#6f6e69]">
        Core mechanics prompt sent in the cache-stable system prefix for every
        Tab completion. Changes apply immediately on save.
      </p>
      <textarea
        value={coreTabPrompt}
        onChange={(e) => onChangePrompt(e.target.value)}
        rows={14}
        className="w-full rounded-[8px] border border-[rgba(55,53,47,0.14)] bg-[#f8f8f7] p-3 font-mono text-[12px] leading-relaxed text-[#37352f] outline-none focus:border-[#2383e2] focus:bg-white"
      />
    </div>
  );
}

interface VoiceSectionProps {
  voiceTab: PostType;
  profile: VoiceProfile;
  onSelectVoiceTab: (postType: PostType) => void;
  onUpdateProfile: (
    patch: Partial<{
      styleRules: string;
      excerpts: string;
      maxCompletionWords: number;
    }>,
  ) => void;
}

export function VoiceSection({
  voiceTab,
  profile,
  onSelectVoiceTab,
  onUpdateProfile,
}: VoiceSectionProps) {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] text-[#6f6e69]">
          Auto-selected by each draft’s Post Type.
        </p>
        <div className="inline-flex rounded-[7px] bg-[#f7f6f3] p-0.5">
          {(["long-form", "short-form"] as const).map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => onSelectVoiceTab(type)}
              className={`rounded-[5px] px-3 py-1 text-[12px] font-medium transition-colors ${
                voiceTab === type
                  ? "bg-white text-[#37352f] shadow-[0_1px_2px_rgba(15,15,15,0.08)]"
                  : "text-[#6f6e69] hover:text-[#37352f]"
              }`}
            >
              {type === "long-form" ? "Long-form" : "Short-form"}
            </button>
          ))}
        </div>
      </div>

      <label className="block space-y-1.5">
        <span className="text-[12px] font-medium text-[#37352f]">
          Style &amp; Anti-Slop Rules
        </span>
        <textarea
          value={profile.styleRules}
          onChange={(e) => onUpdateProfile({ styleRules: e.target.value })}
          rows={6}
          className="w-full rounded-[8px] border border-[rgba(55,53,47,0.14)] bg-[#f8f8f7] p-3 font-mono text-[12px] leading-relaxed text-[#37352f] outline-none focus:border-[#2383e2] focus:bg-white"
        />
      </label>

      <label className="block space-y-1.5">
        <span className="text-[12px] font-medium text-[#37352f]">
          Sample Excerpts (your real writing)
        </span>
        <textarea
          value={profile.excerpts}
          onChange={(e) => onUpdateProfile({ excerpts: e.target.value })}
          rows={5}
          placeholder="Paste 1–3 short paragraphs of your own writing to anchor voice…"
          className="w-full rounded-[8px] border border-[rgba(55,53,47,0.14)] bg-[#f8f8f7] p-3 font-mono text-[12px] leading-relaxed text-[#37352f] outline-none focus:border-[#2383e2] focus:bg-white"
        />
      </label>

      <label className="flex items-center gap-3">
        <span className="text-[12px] font-medium text-[#37352f]">
          Max completion words
        </span>
        <input
          type="number"
          min={4}
          max={60}
          value={profile.maxCompletionWords}
          onChange={(e) =>
            onUpdateProfile({
              maxCompletionWords: Math.max(
                4,
                Math.min(60, Number(e.target.value) || 18),
              ),
            })
          }
          className="w-20 rounded-[6px] border border-[rgba(55,53,47,0.16)] bg-white px-2.5 py-1 text-[13px] tabular-nums text-[#37352f] outline-none focus:border-[#2383e2]"
        />
      </label>
    </div>
  );
}
