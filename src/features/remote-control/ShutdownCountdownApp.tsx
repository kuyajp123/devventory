import { QueryProvider } from '@/app/providers/QueryProvider';
import { ShutdownCountdownPanel } from '@/features/remote-control/components/ShutdownCountdownPanel';

export function ShutdownCountdownApp() {
  return (
    <QueryProvider>
      <ShutdownCountdownPanel />
    </QueryProvider>
  );
}
