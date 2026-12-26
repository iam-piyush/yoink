# Shared Contracts

Canonical interface specifications shared across Yoink components:

- [types.ts](types.ts) — TypeScript DTOs for REST API v1, WebSocket events, and Chrome Native Messaging v1.0.
- [native-messaging.schema.json](native-messaging.schema.json) — JSON Schema (draft 2020-12) for Native Messaging requests & responses.
- [events.schema.json](events.schema.json) — JSON Schema (draft 2020-12) for WebSocket `/api/v1/events` messages.

Any breaking contract change must be recorded in `DECISIONS.md` and synchronized across:
1. `apps/backend/yoink/api/schemas.py`
2. `apps/backend/yoink/native_host/protocol.py`
3. `apps/extension/src/protocol/messages.ts`
4. `apps/web/src/types/yoink.ts`
