import { ArrowLeft, MessageSquareText } from 'lucide-react';
import Link from 'next/link';
import { PikapiLogo } from '@/components/PikapiLogo';

export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0f0f0f] px-4 py-12 text-white">
      <div className="w-full max-w-md rounded-[2px] border border-[#2a2a2a] bg-[#161616] p-8">
        <div className="mb-6 flex items-center justify-between border-b border-[#222222] pb-4">
          <PikapiLogo size={24} />
          <span className="rounded-[2px] border border-[#222222] bg-[#000000] px-2 py-0.5 font-mono text-[11px] text-[#737373]">
            404 · NOT_FOUND
          </span>
        </div>

        <h1 className="text-2xl font-medium tracking-[-0.02em] text-white">
          Page not found in Pikapi Cockpit
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-[#a8a8a8]">
          This route does not exist or has moved. Return to Today&apos;s Cockpit for your schedule
          and meeting recaps.
        </p>

        <div className="mt-6 flex flex-col gap-2.5 sm:flex-row">
          <Link
            href="/"
            className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Back to Today&apos;s Cockpit
          </Link>
          <Link
            href="/meetings"
            className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-[2px] border border-[#333333] bg-[#222222] px-4 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
          >
            <MessageSquareText className="h-3.5 w-3.5 text-[#a8a8a8]" aria-hidden="true" />
            Meetings &amp; Q&amp;A
          </Link>
        </div>
      </div>
    </div>
  );
}
