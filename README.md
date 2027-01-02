# antlerpaw gadka p2p

Anonymous peer to peer group chat for Antler & Paw Labs. No accounts and no server of ours. Message history is kept in each browser's local storage and can be exported or merged from JSON.

Play: https://antlerpaw.github.io/gadka-p2p/

Room: `antlerpaw-gadka`. Nicknames: cwel, debil, pedal, jan, guest.

How it works: Trystero 0.21.5 over public Nostr relays for signaling, WebRTC data channels for messages and presence. The Trystero library is vendored locally in `vendor/trystero-nostr.mjs` (MIT, license in `vendor/trystero-LICENSE.txt`), no CDN at runtime, so the page loads on phones even when esm.run is unreachable. Messages go peer to peer and are not stored. If nobody is online, nobody receives the message. Public relays see signaling metadata, not a hosted chat log. Nicknames are not authenticated, anyone can pick any nick.

History is local to the browser and is not sent to peers. JSON export/import uses stable entry IDs so merging the same archive more than once does not duplicate entries. Older version 1 archives remain importable. History files are limited to 2,000,000 bytes; invalid files leave the current history unchanged. Imports merge with local history, keeping at most the newest 500 entries. The full state export includes history, currently known peers, and pending outbox metadata; importing validates the complete document before changing anything and supports merging or replacing local state. Imported outbox entries have no saved transport callback and need a fresh send callback before delivery.

Use **search local history** to filter messages by author or content, ignoring case and Polish diacritics. Matching text is highlighted and the counter shows matching entries. Clear the search to restore the full history.

Use the optional **from** and **to** dates beside **export history** to export an inclusive range of local calendar days. Leave either date empty for an open-ended range, or both empty for all history. The search field does not affect the export. The resulting JSON can be imported normally.

Use **clear local history** to delete this browser's saved and displayed history after confirmation. This does not delete copies on other devices or previously exported files. If browser storage cannot be accessed, the history is left intact and the status reports the error.

Full state exports use version 2 with a CRC-32 checksum of the UTF-8 bytes of the compact JSON document without its `checksum` property. The checksum detects accidental corruption, not intentional changes; property order is significant, while whitespace around JSON values is not. Version 1 state files remain importable without an integrity check, so only version 2 files can detect corruption through the checksum. Invalid files are rejected before local state changes.

Full state merges resolve records with matching peer or outbox IDs deterministically. Peers use the newer `lastSeen`; outbox records use the newer queue time, then attempt count and retry time, with a stable record comparison for ties. `importState()` returns conflict counts in `result.conflicts` (`peers` and `outbox`). This deterministic merge supports pex and senis workflows across exported state files.

The **diagnose local state** control reports history bounds, peers past their presence timeout, and outbox entries ready to retry or past their retention age. `diagnoseState()` is read-only: it does not expire peers or prune the queue.

Hand drawn rule: no AI graphics, this page has no generated images.

## News
- 2027-01-01: Added read-only local state diagnostics for history, peer freshness, and outbox status.
- 2027-01-01: Added local persistent history and idempotent JSON history merge.
- 2026-12-25: Fixed failed to load p2p library on phones. Trystero vendored locally instead of esm.run CDN, extra Nostr relays, mobile input zoom fix.
- 2026-12-25: P2P chat live, room antlerpaw-gadka, presence, nicknames, no accounts.
