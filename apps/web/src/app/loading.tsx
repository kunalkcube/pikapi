import { Activity } from 'lucide-react';

export default function Loading() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0f0f0f] px-4 text-[#a8a8a8]">
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-3 rounded-[2px] border border-[#222222] bg-[#161616] px-5 py-3 text-sm"
      >
        <Activity className="h-4 w-4 animate-spin text-[#4d6bff]" aria-hidden="true" />
        <span className="font-mono text-xs text-[#a8a8a8]">Loading Pikapi Cockpit…</span>
      </div>
    </div>
  );
}
