-- Denormalize stored (compressed) bytes onto nar so cache-size, logical-byte,
-- closure-stat, and ingest queries read nar directly instead of joining every
-- chunkref and chunk row. Left nullable here so migration stays pure fast DDL;
-- newly published NARs compute it atomically on publication and nightly GC
-- backfills pre-existing rows in paced batches (readers fall back via COALESCE).
ALTER TABLE nar ADD COLUMN file_size INTEGER;

-- Replace plain idx_chunkref_chunk(chunk_id) with covering (chunk_id, nar_id)
-- so chunk-sharing counts, repairChunkFile, and orphan checks stay index-only.
DROP INDEX IF EXISTS idx_chunkref_chunk;
CREATE INDEX IF NOT EXISTS idx_chunkref_chunk ON chunkref(chunk_id, nar_id);

-- Let cron's pending path_purge check and nightly receipt cleanup seek by
-- (state, created_at) instead of scanning large objects JSON blobs.
CREATE INDEX IF NOT EXISTS idx_path_purge_state ON path_purge(state, created_at);
