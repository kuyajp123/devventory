import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { listen } from '@tauri-apps/api/event';
import { useEffect } from 'react';

const CHANGED_EVENT = 'remote-control://changed';

/** Reloads the query when the laptop reports a change. The key must be stable. */
export function useRemoteControlChanges(queryKey: QueryKey) {
  const client = useQueryClient();
  useEffect(() => {
    const unlistenPromise = listen(CHANGED_EVENT, () => {
      void client.invalidateQueries({ queryKey });
    });
    // A change may have happened while the listener was being added.
    void unlistenPromise
      .then(() => client.invalidateQueries({ queryKey }))
      .catch(() => undefined);

    return () => {
      void unlistenPromise
        .then((unlisten) => unlisten())
        .catch(() => undefined);
    };
  }, [client, queryKey]);
}
