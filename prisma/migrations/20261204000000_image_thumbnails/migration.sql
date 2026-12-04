CREATE TYPE "ThumbnailStatus" AS ENUM ('PENDING', 'READY', 'FAILED', 'EVICTED');

ALTER TABLE "stored_files"
  ADD COLUMN "thumbnail_status" "ThumbnailStatus",
  ADD COLUMN "thumbnail_sha256" VARCHAR(64),
  ADD COLUMN "thumbnail_size_bytes" INTEGER,
  ADD COLUMN "thumbnail_updated_at" TIMESTAMPTZ(6);

CREATE INDEX "stored_files_thumbnail_status_thumbnail_updated_at_idx"
  ON "stored_files"("thumbnail_status", "thumbnail_updated_at");
