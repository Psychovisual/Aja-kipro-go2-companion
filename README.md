# AJA Ki Pro GO / GO2 – Bitfocus Companion module

A patched build of the official [companion-module-aja-kipro](https://github.com/bitfocus/companion-module-aja-kipro) (v3.5.0) that works properly with the **AJA Ki Pro GO and GO2**, while staying compatible with the Ki Pro and Ki Pro Ultra.

## Why this exists
to fix the buggy default module
With the stock module, a Ki Pro GO/GO2:

- **Flips between OK (green) and error (red) every few seconds.** The module dropped the whole connection whenever a single poll request was rejected, reconnected 5 s later, and failed again on the next poll. Commands still went through, but the status was almost always red.
- **Never shows timecode.** The GO/GO2 reports timecode as `eParamID_TransportTimecode`; the module only knew the Ki Pro name `eParamID_DisplayTimecode`.
- **Ignores GO/GO2 events.** The GO/GO2 sends values as `{"eParamID_X": "value"}` pairs rather than `{param_id, str_value}` objects, so its events were silently dropped.

## What changed

- **Connection status**
  - Only goes red when the unit really doesn't answer: 3 network failures in a row.
  - If the unit answers but rejects the event request, the event connection is re-opened quietly instead.
  - If the unit keeps rejecting the event request, the module switches to direct polling and shows *Direct polling (no events)*.
- **Timecode**
  - Reads either `eParamID_DisplayTimecode` or `eParamID_TransportTimecode`.
  - Locks onto whichever one returns a valid timecode value.
- **Reply formats** – understands all three formats used across Ki Pro models: event objects, direct-get objects, and key/value pairs.
- **Direct reads**
  - If timecode or transport state doesn't arrive as events, they are read directly every poll cycle.
  - A parameter the unit doesn't have (empty `{}` reply) is dropped after 3 tries, with an info line in the log.
- **Connection resets**
  - Requests go to the Ki Pro one at a time, each on its own new connection, with a 3 s timeout. Its small web server resets connections when it gets several at once or when one is reused, which Node 22 does by default.
  - The status turns red only when nothing has answered for 5 s (or 3 poll intervals, if longer). A single reset or timeout is retried quietly.
  - A failed connect is retried quietly; red only after 3 in a row. During an outage the error is reported once rather than every 5 s.
- **Robustness**
  - A rejected command, or a malformed reply, no longer drops the connection or crashes the module.
  - Each reply item is processed on its own, so one odd item can't stop the rest.
- **Verbose logging** (connection setting) logs raw poll replies and why requests failed. Turn on the *Debug* filter on Companion's log page to see them.

Tested against simulated Ki Pro, Ki Pro Ultra and GO2 replies, and on a real Ki Pro GO2 with Companion 4.3.

## Install

1. Build the package (Node 18+ with Yarn):
   ```
   yarn install
   yarn companion-module-build
   ```
   This produces `aja-kipro-<version>.tgz`.
2. In Companion (4.x or newer), open **Modules** → **Import module package** and choose the `.tgz`.
3. Open your Ki Pro connection, click the pencil next to **Module Version** and select the `-go` version.
4. Set **Polling Rate** to around 250 ms for a smooth timecode display.

Timecode variables are `$(<label>:TC_hours)`, `$(<label>:TC_min)`, `$(<label>:TC_sec)` and `$(<label>:TC_frames)`. At idle the GO2 reports `00:00:00:00`.

Note: if Companion later updates the official kipro module, the update may replace this one. Re-import the package if that happens.

## Credits

Original module © Bitfocus AS and contributors, MIT licensed (see `LICENSE`). GO/GO2 changes in this repository are released under the same license.
