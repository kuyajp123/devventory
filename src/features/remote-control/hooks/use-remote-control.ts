import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRemoteControlChanges } from '@/features/remote-control/hooks/use-remote-control-changes';
import type { RemoteControlStatus } from '@/features/remote-control/models/remote-control';
import { remoteControlGateway } from '@/features/remote-control/services/remote-control.gateway';

const key = ['remote-control', 'status'] as const;

export function useRemoteControl() {
  const client = useQueryClient();
  useRemoteControlChanges(key);
  const status = useQuery({
    queryKey: key,
    queryFn: remoteControlGateway.status,
    networkMode: 'always',
    refetchInterval: 5000,
  });
  const change = useMutation({
    // Turning it off must work without an internet connection.
    networkMode: 'always',
    mutationFn: (operation: () => Promise<RemoteControlStatus>) => operation(),
    onSuccess: async (value) => {
      // An older answer still on its way must not replace this one.
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, value);
    },
  });
  return {
    status,
    busy: change.isPending,
    error: change.error,
    clearError: change.reset,
    setEnabled: (enabled: boolean) =>
      change.mutate(() => remoteControlGateway.setEnabled(enabled)),
    startPairing: () => change.mutate(remoteControlGateway.startPairing),
    answerPairing: (accepted: boolean) =>
      change.mutate(() => remoteControlGateway.answerPairing(accepted)),
    removePhone: (id: string) =>
      change.mutate(() => remoteControlGateway.removePhone(id)),
    setTestMode: (enabled: boolean) =>
      change.mutate(() => remoteControlGateway.setTestMode(enabled)),
    setTestBlock: (blocked: boolean) =>
      change.mutate(() => remoteControlGateway.setTestBlock(blocked)),
  };
}
