import { AppShell } from '@/components/AppShell';
import { TodayView } from '@/components/TodayView';

export default function HomePage() {
  return (
    <AppShell>
      <TodayView />
    </AppShell>
  );
}
