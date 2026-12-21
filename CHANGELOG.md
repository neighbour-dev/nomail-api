# Changelog

This file records notable user-facing changes. Versions follow Semantic Versioning.
The project version is defined in `[workspace.package].version` in the root `Cargo.toml`. All four crates inherit the same version and are not released independently.
Git tags define released versions. Changes after a tag belong under `Unreleased`, even if the source version has not yet been updated. Version `0.1.0` and earlier development history are summarized briefly.

## [Unreleased]

## [0.7.0] - 2026-12-21

### Changed

- **Breaking push preferences API change:** `GET`/`PUT /api/device/push/preferences` now read and write only the current device's `enabled` flag. The four level switches (`low`, `normal`, `high`, `urgent`) moved to `pushPolicy` on each Webhook receiving configuration and are shared by all devices under the same account, defaulting to all enabled for every project.
- **Official mobile push relay:** Server and Workers now use `https://push.nomail.sh` as the official mobile push relay.
- **Breaking server listening configuration change:** Use `NOMAIL_API_BIND` to configure the full listening address (for example, `127.0.0.1:3000` or `[::1]:3000`). `PORT` is no longer read. Native deployments default to `127.0.0.1:3000`, and Docker images default to `0.0.0.0:3000`. To change the host port in Docker Compose, edit `ports` in `compose.yml` directly.
- **Breaking pagination and validation change:** Message and Webhook configuration lists still default to `page=1` and `pageSize=20` when omitted, but explicit empty values, non-integers, `page < 1`, or `pageSize` outside `1–100` now return HTTP `400` instead of silently applying defaults or clamping. When account or Webhook configuration field validation fails, the HTTP `400` response's `msg` may now report multiple invalid fields and their reasons.

### Upgrade notes

- Upgrades from `0.6.0` preserve device-wide push switches and push token registrations, discard old per-device level filters, and enable all four `pushPolicy` levels for existing Webhook configurations. Server applies the migration automatically at startup; Workers deployments must apply D1 migration `0006_project_push_policy.sql` before deploying.
- Native Server operators using `PORT` must switch to `NOMAIL_API_BIND` (for example, `NOMAIL_API_BIND=0.0.0.0:3000` if external access is needed instead of the new `127.0.0.1:3000` default).
- Clients must update `GET`/`PUT /api/device/push/preferences` to send/read only `enabled`, manage level filters through Webhook configuration `pushPolicy`, and avoid sending empty or out-of-range pagination query values. See [Push configuration](docs/push.md).

## [0.6.0] - 2026-11-26

### Added

- Server and Workers support iOS (APNs) and Android (FCM) system notifications through the official relay, using one instance token for both channels. Notification titles use `NoMail: <message title>`, and bodies use the message summary. Delivery jobs are persisted together with new messages.
- `PUT`/`DELETE /api/device/push/token` register or remove the current device's push token. `GET`/`PUT /api/device/push/preferences` manage its overall switch and the four `low`, `normal`, `high`, and `urgent` level switches. The overall switch defaults to off, and all levels default to on. Devices under the same account have independent settings; push switches do not affect the inbox or SSE.
- Added the Uptime Kuma platform (`uptimekuma`), supporting its default JSON Webhooks on both Server and Workers.

### Fixed

- Improved App Store Connect notification rendering: distinguish alternative distribution package events from territory availability events, remove redundant separators when availability information is missing, and preserve valid destination links when resource links are empty. Territory lists containing unexpected value types are now omitted rather than partially parsed; the full content remains available in the raw notification.

### Changed

- **Breaking device API path change:** Device listing moves to `GET /api/device`; device deletion and session revocation move to `DELETE /api/device/{deviceId}` and `DELETE /api/device/{deviceId}/session`. The old `/api/auth/devices` paths are no longer available. Login, logout, and token refresh endpoints are unchanged.

### Upgrade notes

- Upgrades from `0.5.0` preserve existing data. Server creates push-related tables automatically at startup; Workers deployments must apply D1 migration `0005_push.sql` before deploying the new code.
- Clients must update device API paths. To enable mobile push, operators must configure `NOMAIL_PUSH_TOKEN`, and apps must register the device token and enable push for that device after obtaining system notification permission. See [Push configuration](docs/push.md).

## [0.5.0] - 2026-11-14

### Added

- Added the Mailflare platform (`mailflare`) for incoming mail, outgoing mail, delivery failures, and test notifications, with Secret-based signature verification and Delivery ID deduplication on both Server and Workers. Email bodies and attachments are not fetched.
- Refined Gitea native models against a pinned v28.3.0 source snapshot, checking fields across 26 public events, 14 payload types, and custom serialization. Added user `username` and the full User fields for organization objects in repository events. Native JSON nesting, negative system user IDs, and received alias values are preserved; resources are not enriched through network requests.
- Expanded GitHub detail models against a pinned official Webhook specification covering 276 event/action entries and 76 event names. Added native nested fields for repositories/PRs, installations and organizations, security alerts, Projects v2, rulesets, packages, merge queues, and more. Native JSON nesting is preserved; the GitHub API is not called to enrich details.
- Expanded Stripe native models against the pinned official public OpenAPI version `2026-10-28.endive`, modeling 200 resource variants, including deleted resources (not event types), and their detailed nested structures. Coverage includes payments, Checkout, subscriptions, billing, refunds, accounts, and more. Snapshot and Thin events use separate envelope types, distinguish expandable IDs/objects, integer amounts, and decimal strings, and preserve missing/null/present values. Added Thin reasons, related resources, and Snapshot event IDs for structured client rendering. The Stripe API is not called to enrich details.

### Changed

- **Breaking message API and Rust model change:** Removed unified message `source/content` fields. Lists return `summary`, while details expose content through `platformData` and the separate raw endpoint. Same-named native platform fields are unchanged. Search temporarily matches `title + summary`; SSE still sends only the message ID and receipt time.
- **Message summary behavior change:** Newly received messages reuse parsed `PlatformData` to generate and store platform-specific summaries. Whitespace is collapsed, and summaries are limited to 30 Unicode characters, counted as Rust `char` values. Truncated summaries end with `…`, which counts toward the limit. If modeling fails or no non-empty summary can be generated, the stored summary is `Cannot parse message content`, with no fallback to JSON or event descriptions. Summaries are ingestion-time snapshots and are not recomputed when detail parsers change; list queries do not parse raw data on demand.
- **Breaking message database change:** New Server/Workers migrations directly add a `summary` column defaulting to an empty string and drop `source/content`, without legacy database detection, backfilling, or clearing records. Existing messages retain empty summaries, returned unchanged in lists. Old column data is deleted; native platform payloads and raw data are unchanged.
- **Breaking Gitea read projection and Rust API change:** Valid null collection elements now retain their positions, and corresponding Rust fields use collections of nullable elements. Other incompatible element or dictionary value types cause the entire collection field to be omitted while preserving raw data, rather than filtering and reordering elements. Rust callers must update initialization of added fields and collection element access. See [Gitea models](crates/nomail-core/src/webhook/platforms/gitea/README.md).
- **GitHub read projection adjustment and breaking Rust API change:** Root-level `comment`/`workflow` fields accept objects or text, preserving deployment review comments and manually triggered workflow names. Added fields also appear in read projections of already stored raw messages. Arrays/dictionaries that cannot be extracted using the expected element/value types are omitted as a whole and preserved in raw data, rather than filtering invalid elements and changing indices. Rust callers must update enum matches and struct initialization. See [GitHub models](crates/nomail-core/src/webhook/platforms/github/README.md).
- **Breaking Stripe platform data read projection change:** Native JSON nesting is preserved without additional NoMail variant wrappers, but response field sets are not guaranteed to match the old models. Known resources extract fields according to the specification; uncovered historical/unknown fields and values with unexpected types remain in raw data. Unknown resources or resources missing a discriminator still fall back to native objects. Unknown top-level envelopes produce null `platformData`. Clients requiring complete content should read raw data; Rust callers must adapt to the new envelope/resource enums. Signature verification, persistence, priority, and ACK behavior are unchanged. Issuing synchronous authorization decisions are not implemented.
- Initial accounts are now created through the public `POST /api/auth/setup` endpoint; `GET /api/auth/setup` reports initialization status. Usernames and passwords are submitted through the API and validated for strength. `INITIAL_USERNAME`/`INITIAL_PASSWORD` are no longer read, and startup and login no longer create accounts automatically. Existing accounts are unchanged. Setup has no secret or time window, so a new publicly accessible instance could be initialized by someone else first; complete setup promptly after deployment. Redeployment does not clear persisted accounts.
- **Breaking authentication response change:** Removed `requiresAccountSetup` from login, token refresh, account retrieval, and account update responses. Clients should use `initialized` from `GET /api/auth/setup` to determine whether instance account initialization is complete.

## [0.4.0] - 2026-11-12

### Added

- Raw events now include recorded request headers, excluding known authentication, Cookie, and signature headers while preserving other runtime-visible headers, repeated values, and non-ASCII values. **Custom sensitive headers may still be stored, and payloads are not automatically redacted.**

- Expanded Telegram Bot API models to support 29 update types and nested message, media metadata, callback, payment, and Business data. Media is not downloaded, and the Bot API is not called. See breaking field path changes below.

- Added the App Store Connect platform (`appstoreconnect`), using a dedicated Webhook Secret, with 12 notification types and event ID deduplication. Apple APIs are not called to enrich details, and in-app purchase/subscription JWS notifications are not handled.

- Added the standalone Gitea platform (`gitea`), supporting Secret-based signature verification, POST JSON/form payloads, and Issue/PR, Push, Release, Package, Workflow, and other events. A new Delivery ID generated by manual Replay is treated as a new delivery. Upgrading to this version still requires the message storage migration described below.

- Expanded GitHub models with Issue/PR, review, Push, Workflow, Check, Release, Discussion, Deployment, and pre-edit data. See breaking response structure changes below.

### Changed

- OpenAPI JSON is no longer committed to Git and must be generated before development and testing. Releases attach `swagger.json` and its checksum separately; it is not included in Docker images or binary archives. `info.version` now uses the project version instead of the fixed `1.0.0`.

- **Ingestion behavior change:** After successful authentication and required decoding/decryption, unknown events/versions, missing display metadata, and platform modeling failures no longer prevent persistence. Generic display fallbacks are used, and raw data is preserved. Deliveries without a reliable event ID are not deduplicated. Control request handling is unchanged. Authentication, decryption, format decoding, size limit, and storage failures still do not receive successful ACKs.

- **Breaking raw API change:** `GET /api/messages/{id}/raw` no longer returns the raw body directly. It uses the `{ code, msg, data }` JSON envelope, where `data` is `{ header, payload, contentType }`. `header` is an array of header entries, `payload` is always the stored string, including for JSON, and `contentType` is a data field rather than an HTTP response header setting. Empty values, unknown types, and unparseable payloads remain queryable. Clients must update raw content parsing and download logic.

- **Platform data now uses read-time projections:** `platformData` is generated on demand from the stored provider and raw data, independently of current credentials. Future model updates may change projection results. In detail and status update responses, this field may be null, with a new `platformDataError` explaining why; the error field is null on success. Clients can no longer assume models are always available. Generic display fields, metadata, and user state still use stored values. Projection failures do not affect message management or raw queries.

- **Breaking platform data model change:** All platforms now use `platformData.event = { header, payload }` for allowlisted delivery headers and modeled fields in their native nesting. Removed artificial grouping, flattened fields, and derived fields. GitHub PR branches must now be read from `event.payload.pull_request.head.ref` and `event.payload.pull_request.base.ref`. GitLab, Stripe, Slack, Feishu, and Shopify clients must adapt to native paths and value types. See [Core documentation](crates/nomail-core/README.md) for concrete types. The old format is not supported.

- **Telegram field migration:** Removed the `chat_id/message_id/callback_query_id` summary fields. Read the corresponding message or callback branch under `platformData.event.payload` instead. `update_id` is at the payload root, with no additional `update` wrapper. Old platform data is not backfilled.

### Fixed

- Platform payloads now distinguish missing fields, explicit nulls, and present values. Missing fields are no longer filled with nulls or empty collections; explicitly supplied empty values, false, and 0 are preserved. Clients relying on fixed field sets must adapt.

- Upgraded the Docker build environment to Alpine 3.24 and the runtime image to Alpine 3.24.4, installing that branch's system security updates during builds.

### Upgrade notes

**Old messages are incompatible. No historical message conversion or backward-compatible reading is provided. Do not use the following upgrade procedure if you need to retain old messages.**

1. Back up the database and configuration, stop the old instance, and stop incoming writes.
2. The operator must manually delete all rows from `notify_messages`, including soft-deleted records. Deleting messages only in a client is insufficient. The entire database need not be cleared; accounts, devices, and configurations can be retained.
3. Apply the third migration, which adds `raw_headers` and drops `platform_data`. Server runs it transactionally at startup; Workers deployments must apply `0003_raw_storage.sql` before switching to the new code. **The migration fails if the message table is not empty; the application does not automatically delete messages.**
4. Update clients to handle the raw response, platform field paths, and nullable projections. The migrated database cannot be used directly with the old application; rolling back requires restoring the pre-upgrade backup.

## [0.3.0] - 2026-11-07

### Added

- Added `GET /api/messages/cursor`, supporting `before` for historical messages and `after` for new messages in ascending batches. It reuses message list filters and preview structures, returns first/last and continuation cursors, and does not count totals. The existing `page` pagination endpoint is unchanged. Server and Workers create composite cursor query indexes through new migrations.

### Changed

- **Breaking SSE API change:** The `data` in `message.created` now contains only the message `id` and server receipt time `receivedAt` (UTC, matching `createdAt` in message APIs). It no longer includes title, source, level, status, or other message fields. Clients should fetch data through message list or detail endpoints after receiving a notification. They must still re-query the inbox after reconnecting; event replay is not supported.
- GitHub Release bodies now use the matching version's changelog entry. Release validation stops publishing if the entry is missing, duplicated, or empty. Binary attachments and SHA-256 checksum files are unchanged.

### Upgrade notes

- Upgrades from `0.2.0` preserve existing databases and configuration. Server applies the cursor index migration automatically at startup; Workers deployments must apply the new D1 migration according to the installation guide. The migration only adds indexes, without adding business columns or deleting data. Back up before upgrading.
- Clients relying on old SSE message fields must adapt. Cursor queries paginate by receipt order and are not a reliable synchronization log. See [Message cursor queries](https://git.neighbour.sg/neighbour/nomail-docs/src/branch/main/reference/message-cursor.md).

## [0.2.0] - 2026-11-04

### Added

- Webhook configurations now expose GitLab, Stripe, Slack, Telegram, and Shopify, using Core's strongly typed platform configurations alongside Generic, GitHub, and Feishu.
- Tag-based releases now provide Linux AMD64 and ARM64 native binary archives and SHA-256 checksum files, including the server, key generation, and account reset tools. Added binary installation instructions that do not require Docker.

### Changed

- **Breaking Webhook API change:** Creating a configuration requires `name` and `platform`; `platform.provider` selects the corresponding `credentials` type. Removed the old top-level `provider`, `secret`, and configuration `source` fields. Unknown fields, incorrect types, and incomplete platform replacements are strictly rejected. The message's own source field is unaffected.
- Omitted PATCH fields remain unchanged. Supplying `platform` replaces the entire platform and credentials. Empty requests do not update timestamps; an empty string clears `description`. Queries return only platform and authentication mode summaries, never credentials.
- Feishu Verification Token and Encrypt Key are configured independently, supporting Token-only and encrypted event modes. Generic unauthenticated mode must be selected explicitly; other platforms require their respective credentials. Stripe supports multiple signing secrets for rotation.
- Platform configuration, pure validation, and authentication parameter construction move into Core's platform directories. App retains configuration management, ownership, enable/disable state, and encrypted persistence of the complete configuration. Server and Workers share the same contracts.
- **Breaking database change:** The SQLite/D1 table creation baseline replaces `encrypted_secret` with `encrypted_platform` and removes configuration `source`, without migration support for old databases. Back up before upgrading, initialize a new database, and recreate configurations. Old accounts, messages, and other data are neither imported automatically nor deleted. Server rejects old databases missing the new configuration column at startup.
- Changed the license from AGPL-3.0-only to FSL-1.1-ALv2, with NEIGHBOUR PTE. LTD. as licensor. Each version becomes available under Apache-2.0 two years after its release. Existing grants for versions previously released under AGPL are unaffected. See [LICENSE](LICENSE) for terms.
- Installation guides now use published GHCR images and cover binary installation, configuration, and upgrade considerations. Platform references now cover receiving and configuration protocols for seven platforms. Removed outdated requirements and migration notes.

### Fixed

- When a Feishu Encrypt Key is configured, ordinary events delivered in plaintext are rejected, even with a valid signature. URL verification still uses the separate Token validation flow.

## [0.1.0] - 2026-11-03

The first tagged release, summarizing earlier development:

- A single-user, self-hosted notification inbox backend with Server (Actix Web + SQLite) and Cloudflare Workers (D1 + Durable Objects) runtimes. Includes accounts and device sessions, Webhook receiving configurations, message management, raw content access, and live SSE updates.
- Product integrations for Generic, GitHub, and Feishu Webhooks, with source authentication, platform verification requests, and idempotent persistence. The standalone Core library supports parsing protocols for additional platforms.
- OpenAPI, deployment and contribution documentation, native dual-architecture CI, GHCR multi-architecture images, and automatic tag-based releases. Supports proxy source IP parsing, and health checks are no longer rate-limited.

<!-- When releasing, move Unreleased entries under the actual version and release date, keeping Unreleased. Do not change the scope of previously released tags. -->
