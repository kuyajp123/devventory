# Remote shutdown design

**Status:** Accepted. The Worker, desktop, and phone parts are built. The Worker is deployed, and a real phone and laptop passed the joint test in test mode on 2026-12-28. The first real shutdown, a normal request, worked on 2026-12-29. A forced request also worked that day while the laptop was locked, and a normal one did not. The owner ended the final test that day and accepted the questions that are still open under "The final test".

**Date:** 2026-12-28

## Goal

Shut down the laptop from the Devventory phone app, without getting up and without letting anyone else do it.

The laptop must be awake, online, signed in to Windows, and running Devventory (the tray is enough). This feature cannot wake a sleeping laptop or turn it on.

## Agreed behavior

- Off by default. It is turned on in Devventory on the laptop.
- Shutdown is the only action. The laptop never accepts free-form commands.
- The laptop makes only outgoing connections. It keeps one WebSocket open to Cloudflare, so requests arrive almost instantly.
- Every request needs a fingerprint or the phone's screen lock.
- The laptop shows a 60-second countdown with **Cancel**. The phone shows the time left and can cancel too.
- A request works once and expires 2 minutes after it was made.
- Unsaved work stops a normal shutdown. **Force shut down** is a separate request with its own warning and fingerprint check.
- Phones are paired by QR code and can be removed on the laptop.

## How a shutdown works

1. The user taps **Shut down** and confirms with a fingerprint or screen lock.
2. The phone signs the request with a key that never leaves its secure hardware.
3. The Worker checks the account, and the account's Durable Object stores the request and sends it down the laptop's WebSocket.
4. The laptop checks the signature, phone, target laptop, action, expiry, and that it was never used before.
5. The laptop records the request as used **before** starting the countdown, so a restart cannot replay it.
6. When the countdown ends, the laptop asks Windows to shut down.

The phone shows each state: `waiting`, `countdown`, `cancelled`, `shutting_down`, `blocked`, `expired`, or `rejected`. `shutting_down` means the laptop asked Windows. The laptop cannot confirm it is off, so the phone says "Your computer has disconnected" once the connection closes.

**Time left:** the laptop sends how many milliseconds are left, not a time, so a wrong clock on either side does not matter.

**Cancelling from the phone** needs no signature or fingerprint, because it can only keep the laptop on. The Worker passes it to the laptop, and sends it again if the laptop reconnects during the countdown. Only the laptop's own report makes the phone say "Shutdown cancelled". The one exception is a request that never reached the laptop, which the Worker cancels itself.

**Closing the phone app** does not stop the shutdown. The phone saves the request, without its signature, and opens on its countdown if the app is started again within about 5 minutes.

## Unsaved work

Devventory does not look inside other apps and cannot tell what is unsaved. **Windows asks every open app whether it can close**, and an app with unsaved work can object.

| Situation                                                  | Result                                                         |
| ---------------------------------------------------------- | -------------------------------------------------------------- |
| An app objects, for example with a "Save changes?" message | Windows waits, and the laptop stays on                         |
| An app saves drafts itself                                 | It closes, and normally restores the draft later               |
| An app never objects, or runs in a terminal                | It closes, and **unsaved work or a running job can be lost**   |

Windows does not cancel the shutdown when an app objects. It [stays in progress until someone at the laptop responds](https://learn.microsoft.com/en-us/windows/win32/api/winreg/nf-winreg-initiatesystemshutdownexa), and some apps may already have closed. [Console apps and apps without a visible window cannot object](https://learn.microsoft.com/en-us/windows/win32/shutdown/shutdown-changes-for-windows-vista).

If Devventory is still running 30 seconds after asking Windows to shut down, it reports `blocked`. The phone then says "Your computer is still on. An app may have unsaved work" and offers **Force shut down**. Devventory asks Windows to close it after other apps so it can report this. That is not proven for the installed app (see "The final test").

Windows can also refuse, for example a normal request while another Windows user is signed in. The laptop then reports `shutting_down` and `blocked` at once, and its log and countdown window say why.

**A locked laptop:** Windows refuses a normal request (error 1271). Asking with `ExitWindowsEx` without a force flag was tried on 2026-12-29, and the laptop stayed on. So the laptop reports `blocked` with the reason `locked`, and the phone says that the laptop is locked, cannot check for unsaved work, and that **Force shut down** may lose it. Devventory never forces on its own.

## Pairing

1. On the laptop, the user turns on remote shutdown and chooses **Pair a phone**.
2. The laptop shows a QR code containing the laptop ID, a pairing ID, and a random 256-bit secret. It expires after 5 minutes and works once.
3. The phone, signed in to the same account, scans it and creates a P-256 signing key.
4. The phone sends its public key, with an HMAC-SHA-256 proof made from the secret. **The secret itself is never sent to the Worker.**
5. The laptop checks the proof, shows the phone's name, and asks the user to allow it.

The proof stops a compromised Worker or account from swapping in another phone's key. The laptop stores the trusted public keys locally and never accepts replacements from the cloud. Removing a phone takes effect on the laptop immediately, even offline.

## The connection

Each workspace gets one [Durable Object](https://developers.cloudflare.com/durable-objects/best-practices/websockets/), which holds the laptop's WebSocket and all remote shutdown state.

- **Opening it:** the Worker checks the Firebase sign-in and the laptop's device credential before accepting the connection. Credentials go in headers, never in the URL.
- **When it is open:** only while the feature is on, a phone is paired or pairing, and the user is signed in.
- **Idle:** the Durable Object uses WebSocket hibernation, so an idle connection is not charged for running time.
- **Dead connections:** the laptop sends a protocol ping every 60 seconds and reconnects if there is no reply.
- **Reconnecting:** after sleep, network changes, or Cloudflare updates, the laptop retries with random delays growing from about 1 second to 5 minutes.
- **Catching up:** on every connection, the Durable Object sends any request that has not expired. Receiving the same request twice is harmless, because each one works once.
- **Sign-in renewal:** the laptop reconnects before its hourly sign-in token expires. Nothing is sent over a connection whose token has expired.
- **Closing it:** a new connection replaces the old one. Replacing the registered laptop closes its connection the next time the new laptop or a phone uses remote control, and nothing is sent to it before then. Signing out or turning the feature off makes the laptop disconnect.

If the sign-in has expired, both apps say so clearly instead of appearing ready.

## What this protects against

| Threat                                | Protection                                                            |
| ------------------------------------- | --------------------------------------------------------------------- |
| Someone gets into the account         | They have no paired key, so the laptop rejects their requests         |
| The Worker or its database is hacked  | It cannot sign requests. It could still block or delay them           |
| An old request is sent again          | Used request IDs are stored on the laptop, and requests expire        |
| A phone is stolen while unlocked      | Every request still needs a fingerprint or screen lock                |
| A thief knows the phone's screen lock | **Not protected.** Remove the phone on the laptop                     |
| The laptop has malware                | **Not protected.** It could already shut the laptop down              |

## Changes in each part

### Cloudflare Worker (this repository)

Today the Worker rejects every write from a phone with `DEVICE_REQUIRED`. Keep that rule and add a narrow exception for these routes only:

| Route                                        | Caller | Purpose                                 |
| -------------------------------------------- | ------ | --------------------------------------- |
| `POST /v1/remote/pairings`                   | Laptop | Open a pairing                          |
| `POST /v1/remote/pairings/:id/phone`         | Phone  | Send the public key and proof           |
| `GET /v1/remote/pairings/:id`                | Phone  | Read whether it was accepted            |
| `POST /v1/remote/pairings/:id/result`        | Laptop | Accept or reject the phone              |
| `DELETE /v1/remote/phones/:id`               | Laptop | Remove a phone                          |
| `POST /v1/remote/requests`                   | Phone  | Create a signed request                 |
| `GET /v1/remote/requests/:id`                | Phone  | Read its state                          |
| `GET /v1/remote/connect`                     | Laptop | Open the WebSocket                      |

- The laptop reports progress over the WebSocket.
- Add a SQLite-backed Durable Object class, which the free plan requires. It stores pairings, phones, and requests, so D1 needs no new tables and Cloud Sync's D1 write limit is not used.
- Choose the Durable Object from the workspace the Worker verified, never from an ID sent by a client.
- Laptop routes require the current device credential. Replacing the registered laptop invalidates its pairings.
- Use separate rate limits from Cloud Sync, limit reconnections, and allow one connection and one active request per laptop.
- Allow at most five paired phones per laptop.
- Delete finished requests after 24 hours.

The messages, states, and errors are in `cloud/contracts/README.md`.

### Desktop app (this repository)

- Add a `remote_control` feature in Rust and `remote-control` in React. Only Rust holds secrets, verifies signatures, or shuts down Windows.
- Add an append-only SQLite migration for paired phones and used requests. The on/off setting uses the existing `application_settings` table.
- Run the WebSocket separately from Cloud Sync, using a Rust WebSocket library. Cloud Sync may be paused, but the laptop must be registered to the account.
- Show the countdown in a small always-on-top window that does not take the keyboard away from other apps. Closing it cancels the shutdown, and a countdown that cannot be shown never runs. Commands are limited to the windows that need them.
- Cancel the countdown if the laptop sleeps, the account signs out, the phone is removed, or the feature is turned off.
- Ask Windows directly instead of running `shutdown.exe`, whose countdown option also forces apps to close.
- The installed app has no test mode. Turning on remote shutdown there asks for confirmation, because requests are real from then on.

### Phone app (`devventory_app`)

- Add a `remote_control` feature with pairing, shutdown, and progress screens.
- Send requests over HTTPS. Read progress every 2 seconds, only while a shutdown is in progress and the screen is open.
- Android first, on Android 11 or later. The app supports Android 7, so older phones hide the feature.
- Create the key in Android Keystore and require authentication for every signature, through a small Kotlin bridge.
- Add camera permission for scanning. The secret and signed requests are never logged or cached.
- iPhone support is a later step.

### Rules to update

These currently describe the phone and cloud as read-only, and must change with the code: `AGENTS.md`, `docs/mobile-read-api-v1.md`, and the phone app's description. Record the decision as an ADR in `docs/decisions/`.

## Signed request

The signature covers this exact text, in this order, joined by line breaks:

```text
devventory-remote-v1
action        shutdown
mode          normal | force
workspaceId
deviceId
phoneId
requestId
issuedAt      Unix seconds
expiresAt     issuedAt + 120
```

The labels above are for reading; only the values are signed. The laptop builds the text itself from validated fields. It allows a 30-second clock difference and otherwise shows a "check your phone's clock" message. Both apps and the Worker share test examples of valid and invalid requests.

## Cost

An idle laptop mainly reconnects to renew its sign-in, about 24 times a day, plus reconnections after sleep or network changes. Each shutdown adds up to about 100 progress checks from the phone.

The free plan includes [100,000 Durable Object requests a day](https://developers.cloudflare.com/durable-objects/platform/pricing/) and 100,000 Worker requests a day, shared by all users. That should support **more than 1,000 laptops**. This is an estimate and must be measured before opening the app to many users.

Cloud Sync shares the Worker limit. Its D1 writes are a separate and more urgent limit, because each change resends a whole project. That needs its own fix and is not part of this design.

## Alternatives considered

- **Checking on a timer:** simplest, but slower. Every 30 seconds uses 2,880 requests a day per laptop, or about 34 laptops on the free plan.
- **Firebase Realtime Database:** almost instant and somewhat easier, but the free plan stops at [100 connections](https://firebase.google.com/docs/database/usage/limits), and account and device checks would have to be rebuilt as access rules.
- **Supabase Realtime:** adds a new provider, allows [200 free connections](https://supabase.com/docs/guides/realtime/limits), and pauses inactive free projects.

## Test mode

**Only development builds have test mode. It is their default, and nothing is shut down in it.** Everything else is real: pairing, signatures, the WebSocket, the countdown, and Cancel. Only the last step is replaced with a log line:

```text
[TEST MODE] Request accepted from 'Pixel 8' (normal)
[TEST MODE] Countdown finished. Windows would shut down now. Nothing was shut down.
```

- The owner leaves test mode by turning on **Settings → Remote Shutdown → Real shutdown** and confirming. The choice is remembered after a restart. If it cannot be read, the laptop stays in test mode.
- Changing the mode cancels a running countdown, so a countdown always does what its window says.
- The settings page, the countdown window, and the phone all show **Test mode**, so a simulated shutdown is never mistaken for a real one.
- **Settings → Remote Shutdown** shows these lines in a test log. They are cleared when Devventory restarts.
- Test mode can also pretend that an app blocked the shutdown, to test the `blocked` message and **Force shut down**.
- Automated tests use a pretend Windows. The one call that shuts down the laptop, in `power.rs`, is left out of test builds.
- The final test runs in a development build, so the feature is proven before any installed app can use it.

Test mode cannot show how Windows itself behaves, so only the final test could answer the questions under "The final test".

## Build order

1. **Worker and shared contract**, tested locally and deployed on 2026-12-28.
2. **Desktop**, in test mode.
3. **Phone app.**
4. **Joint test in test mode** on the real laptop and phone. This needs the Worker deployed, with the owner's approval.
5. **Final test.** The real shutdown is a small, separate change. Only the owner turns it on and runs it, with all work saved.
6. **Release**, with the owner's approval. The phone app also has to show remote shutdown outside its development version, and drop its text about testing.

The owner decided on 2026-12-29 to release the desktop part with the results below.

### The final test

Done on 2026-12-29 with a development build.

- Does shutdown work, normally and forced, while the laptop is locked? **Answered on 2026-12-29:** only forced.
- What does unsaved work do? **Paint:** Windows showed "This app is preventing shutdown", and the laptop stayed on. Notepad, Word, VS Code, and a browser form were not tried.
- Can Devventory stay open last and report `blocked`? **Not proven.** In the Paint test it was closed first, so the phone said "Your computer has disconnected" although the laptop was on. The development build runs inside a terminal, which closes with the other apps. The installed app has no terminal, but was not tested.
- How long does Windows wait for a blocked app before giving up? Not measured. It was still waiting after a minute.
- Does Devventory's own window still work after a blocked shutdown? Not tested.
- Does a forced request work while a normal one is waiting? Not tested.

If Devventory cannot report `blocked`, the phone will instead say that the laptop did not confirm it shut down.

### Tests that must pass

- Nothing in test mode or automated tests can shut down Windows.
- A cancelled countdown, or one whose mode changed, never reaches Windows.
- Changed, expired, repeated, wrong-laptop, unknown-phone, and removed-phone requests are all rejected.
- A swapped public key or wrong pairing proof is rejected.
- Restarting during a countdown never causes a second shutdown.
- Cancel on either side, sign-out, or turning the feature off during the countdown stops the shutdown.
- One account can never see or affect another account's laptop.
- A request sent while the laptop is offline is delivered if it reconnects in time, and expires otherwise.
- Expired sign-ins, replaced laptops, and old connections receive nothing.
- An idle connection hibernates, and still delivers a request afterwards.

## Not included

Restart, sleep, lock, wake, scheduled shutdown, running commands, and several laptops per account.
