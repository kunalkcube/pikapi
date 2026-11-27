import { Suspense } from 'react';
import { AppShell } from '@/components/AppShell';
import { MeetingDetailView } from '@/components/MeetingDetailView';

export default async function MeetingDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <AppShell>
      <Suspense
        fallback={
          <div className="rounded-[2px] border border-[#222222] bg-[#161616] p-8 text-center font-mono text-xs text-[#737373]">
            Loading meeting details…
          </div>
        }
      >
        <MeetingDetailView meetingId={id} />
      </Suspense>
    </AppShell>
  );
}
