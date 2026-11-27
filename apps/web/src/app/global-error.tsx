'use client';

import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useEffect } from 'react';
import { PikapiLogo } from '@/components/PikapiLogo';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Pikapi global cockpit error:', error);
  }, [error]);

  return (
    <html lang="en" className="dark">
      <body className="flex min-h-screen items-center justify-center bg-[#0f0f0f] px-4 py-12 font-sans text-white antialiased">
        <div
          role="alert"
          className="w-full max-w-md rounded-[2px] border border-[#e5484d]/30 bg-[#161616] p-8"
        >
          <div className="mb-6 flex items-center justify-between border-b border-[#222222] pb-4">
            <PikapiLogo size={24} />
            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.06em] text-[#e5484d]">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              Critical Fault
            </span>
          </div>

          <h1 className="text-2xl font-medium tracking-[-0.02em] text-white">
            Pikapi Cockpit crashed unexpectedly
          </h1>
          <p className="mt-2 break-words text-sm leading-relaxed text-[#a8a8a8]">
            {error.message?.trim()
              ? error.message
              : 'A critical application error occurred. Reload to recover your session.'}
          </p>
          {error.digest ? (
            <div className="mt-4 rounded-[2px] border border-[#222222] bg-[#000000] px-3 py-2 font-mono text-xs text-[#a8a8a8]">
              Error ID: {error.digest}
            </div>
          ) : null}
          <div className="mt-6 flex flex-col gap-2.5 sm:flex-row">
            <button
              type="button"
              onClick={() => reset()}
              className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-[2px] bg-[#0007cd] px-4 text-xs font-medium text-white transition-colors hover:bg-[#0c14e6] active:bg-[#0005a3]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Reload Cockpit
            </button>
            <a
              href="/"
              className="inline-flex h-10 flex-1 items-center justify-center rounded-[2px] border border-[#333333] bg-[#222222] px-4 text-xs font-medium text-white transition-colors hover:bg-[#2a2a2a]"
            >
              Back to Today&apos;s Cockpit
            </a>
          </div>
        </div>
      </body>
    </html>
  );
}
