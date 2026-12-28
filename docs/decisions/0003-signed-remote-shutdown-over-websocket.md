# ADR-0003: Relay signed shutdown requests through a Durable Object

## Status

Accepted by the user. The Worker, desktop, and phone parts passed a joint test in test mode on 2026-12-28. The first real shutdown worked on 2026-12-29. Locked, blocked, and forced shutdowns are still to be tested.

## Date

2026-12-28

## Context

The user wants to shut down their laptop from the phone app. The laptop cannot be reached directly from outside its network, and until now the phone could only read from the Worker. A stolen account or a compromised Worker must not be enough to shut down the laptop.

## Decision

Pair phones by QR code. The phone signs each request with a key protected by its secure hardware, and the laptop verifies it against keys it stores locally. The Worker only relays requests and cannot create one.

Keep one WebSocket from the laptop to a Durable Object per workspace, using hibernation. The object also stores pairings, phones, and requests, so Cloud Sync's D1 write limit is not affected.

Allow phone writes only under `/v1/remote/`. The rule against every other phone write is unchanged.

## Alternatives considered

Checking on a timer, Firebase Realtime Database, and Supabase Realtime are compared in `docs/remote-shutdown-design.md`. Account sign-in without phone keys was rejected because anyone with the account could shut down the laptop.

## Consequences

- The Worker gains a Durable Object class and its first Wrangler migration.
- The laptop needs a WebSocket client with reconnection and sign-in renewal.
- Losing or replacing the laptop or phone requires pairing again.
