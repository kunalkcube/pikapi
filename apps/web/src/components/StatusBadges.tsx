'use client';

import type { AgentTurnTier, MeetingState, SensitivityLevel } from '@/lib/types';

const STATE_STYLES: Record<
  MeetingState,
  { label: string; className: string; pipClass?: string; pulse?: boolean }
> = {
  SCHEDULED: {
    label: 'Scheduled',
    className: 'border-[#222222] bg-[#161616] text-[#888888]',
  },
  PREPARING: {
    label: 'Preparing',
    className: 'border-[#2a2a2a] bg-[#181818] text-[#ffffff]',
    pipClass: 'bg-[#4d6bff]',
  },
  JOINING: {
    label: 'Joining',
    className: 'border-[#4d6bff]/40 bg-[#181818] text-[#ffffff]',
    pipClass: 'bg-[#4d6bff]',
    pulse: true,
  },
  IN_LOBBY: {
    label: 'In Lobby',
    className: 'border-[#c99738]/35 bg-[#181818] text-[#c99738]',
    pipClass: 'bg-[#c99738]',
    pulse: true,
  },
  ACTIVE_LISTENING: {
    label: 'Live · Listening',
    className: 'border-[#4d6bff]/40 bg-[#181818] text-[#ffffff]',
    pipClass: 'bg-[#4d6bff]',
    pulse: true,
  },
  SPEAKING: {
    label: 'Live · Speaking',
    className: 'border-[#4d6bff]/55 bg-[#202020] text-[#ffffff]',
    pipClass: 'bg-[#4d6bff]',
    pulse: true,
  },
  SHADOW_NOTETAKER: {
    label: 'Live · Notetaker',
    className: 'border-[#4d6bff]/35 bg-[#181818] text-[#ffffff]',
    pipClass: 'bg-[#4d6bff]',
  },
  POST_PROCESSING: {
    label: 'Processing',
    className: 'border-[#2a2a2a] bg-[#181818] text-[#a8a8a8]',
    pipClass: 'bg-[#a8a8a8]',
    pulse: true,
  },
  READY: {
    label: 'Attended',
    className: 'border-[#333333] bg-[#1a1a1a] text-[#ffffff]',
  },
  FAILED: {
    label: 'Failed',
    className: 'border-[#e5484d]/30 bg-[#181818] text-[#e5484d]',
  },
  NEEDS_AUTH: {
    label: 'Needs Auth',
    className: 'border-[#c99738]/35 bg-[#181818] text-[#c99738]',
  },
};

export function MeetingStateBadge({ state }: { state: MeetingState }) {
  const cfg = STATE_STYLES[state] ?? {
    label: String(state),
    className: 'border-[#222222] bg-[#161616] text-[#a8a8a8]',
  };
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-[2px] border px-2 py-0.5 text-[11px] font-medium leading-4 ${cfg.className}`}
    >
      {cfg.pipClass ? (
        <span
          className={`h-1.5 w-1.5 rounded-[1px] ${cfg.pipClass} ${cfg.pulse ? 'animate-pulse' : ''}`}
          aria-hidden="true"
        />
      ) : null}
      {cfg.label}
    </span>
  );
}

const SENSITIVITY_STYLES: Record<SensitivityLevel, { label: string; className: string }> = {
  public_team: {
    label: 'Public Team',
    className: 'border-[#333333] bg-[#202020] text-[#ffffff]',
  },
  internal_only: {
    label: 'Internal Only',
    className: 'border-[#222222] bg-[#161616] text-[#a8a8a8]',
  },
  restricted: {
    label: 'Restricted (Never Disclose)',
    className: 'border-[#e5484d]/30 bg-[#181818] text-[#e5484d]',
  },
};

export function SensitivityBadge({ sensitivity }: { sensitivity: SensitivityLevel }) {
  const cfg = SENSITIVITY_STYLES[sensitivity] ?? {
    label: String(sensitivity),
    className: 'border-[#222222] bg-[#161616] text-[#a8a8a8]',
  };
  return (
    <span
      className={`inline-flex items-center rounded-[2px] border px-2 py-0.5 text-[11px] font-medium leading-4 ${cfg.className}`}
    >
      {cfg.label}
    </span>
  );
}

const TIER_STYLES: Record<AgentTurnTier, { label: string; className: string }> = {
  tier1_grounded_fact: {
    label: 'Tier 1 · Grounded Fact',
    className: 'border-[#333333] bg-[#202020] text-[#ffffff]',
  },
  tier2_commitment_or_approval: {
    label: 'Tier 2 · Commitment / Approval',
    className: 'border-[#c99738]/35 bg-[#181818] text-[#c99738]',
  },
  tier3_unknown_or_restricted: {
    label: 'Tier 3 · Unknown / Restricted',
    className: 'border-[#e5484d]/30 bg-[#181818] text-[#e5484d]',
  },
  whisper: {
    label: 'Owner Whisper',
    className: 'border-[#4d6bff]/45 bg-[#181818] text-[#ffffff]',
  },
};

export function TierBadge({ tier }: { tier: AgentTurnTier }) {
  const cfg = TIER_STYLES[tier] ?? {
    label: String(tier),
    className: 'border-[#222222] bg-[#161616] text-[#a8a8a8]',
  };
  return (
    <span
      className={`inline-flex items-center rounded-[2px] border px-2 py-0.5 text-[11px] font-medium leading-4 ${cfg.className}`}
    >
      {cfg.label}
    </span>
  );
}
