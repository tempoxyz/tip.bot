-- Make OUSD the default tip token for Tempo's own Slack workspace on mainnet. Migration 0026 matched
-- no row: it targeted the Enterprise Grid ID (T098H03GGE6), but Tipbot keys the workspace by its team
-- ID, T092R71U6QY. Only a workspace still on USDC.e changes, so a later choice in settings stays.
UPDATE "workspace"
SET
  "default_token_address" = '0x20c0000000000000000000006a37DA5C996874BE',
  "updated_at" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE "provider" = 'slack'
  AND "provider_id" = 'T092R71U6QY'
  AND "chain_id" = 4217
  AND "default_token_address" = '0x20C000000000000000000000b9537d11c60E8b50';
