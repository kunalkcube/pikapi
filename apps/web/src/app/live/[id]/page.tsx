import { AppShell } from '@/components/AppShell';
import { LiveCockpitView } from '@/components/LiveCockpitView';

export default async function LiveMeetingPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <AppShell activeMeetingId={id}>
      <LiveCockpitView meetingId={id} />
    </AppShell>
  );
}
