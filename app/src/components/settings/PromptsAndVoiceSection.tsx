import type { VoiceProfile } from "../../../../shared/types.ts";
import { Input, Textarea } from "../ui/input.tsx";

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
      <p className="text-[13px] text-ink-secondary">
        Core mechanics prompt sent in the cache-stable system prefix for every
        Tab completion. Changes apply immediately on save.
      </p>
      <Textarea
        value={coreTabPrompt}
        onChange={(e) => onChangePrompt(e.target.value)}
        rows={14}
        className="rounded-[8px] p-3 font-mono text-[12px]"
      />
    </div>
  );
}

interface VoiceSectionProps {
  profile: VoiceProfile;
  onUpdateProfile: (patch: Partial<VoiceProfile>) => void;
}

export function VoiceSection({
  profile,
  onUpdateProfile,
}: VoiceSectionProps) {
  return (
    <div className="space-y-4">
      <p className="text-[13px] text-ink-secondary">
        Applied to Tab completions, Next-Edit suggestions, and ⌘K rewrites
        across your posts.
      </p>

      <label className="block space-y-1.5">
        <span className="text-[12px] font-medium text-ink">
          Style &amp; Anti-Slop Rules
        </span>
        <Textarea
          value={profile.styleRules}
          onChange={(e) => onUpdateProfile({ styleRules: e.target.value })}
          rows={6}
          className="rounded-[8px] p-3 font-mono text-[12px]"
        />
      </label>

      <label className="block space-y-1.5">
        <span className="text-[12px] font-medium text-ink">
          Sample Excerpts (your real writing)
        </span>
        <Textarea
          value={profile.excerpts}
          onChange={(e) => onUpdateProfile({ excerpts: e.target.value })}
          rows={5}
          placeholder="Paste 1–3 short paragraphs of your own writing to anchor voice…"
          className="rounded-[8px] p-3 font-mono text-[12px]"
        />
      </label>

      <label className="flex items-center gap-3">
        <span className="text-[12px] font-medium text-ink">
          Max completion words
        </span>
        <Input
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
          className="w-20 tabular-nums"
        />
      </label>
    </div>
  );
}
