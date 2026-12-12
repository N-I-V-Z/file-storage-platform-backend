CREATE TYPE "UploadSessionStatus" AS ENUM ('UPLOADING', 'PROCESSING', 'VERIFIED', 'READY', 'FAILED', 'CANCELLED', 'EXPIRED');

CREATE TABLE "upload_sessions" (
  "id" UUID NOT NULL,
  "project_id" UUID NOT NULL,
  "file_id" UUID NOT NULL,
  "actor_type" VARCHAR(16) NOT NULL,
  "actor_id" UUID NOT NULL,
  "status" "UploadSessionStatus" NOT NULL DEFAULT 'UPLOADING',
  "size_bytes" BIGINT NOT NULL,
  "offset_bytes" BIGINT NOT NULL DEFAULT 0,
  "full_sha256" VARCHAR(64),
  "failure_code" VARCHAR(64),
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "processing_deadline" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "upload_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "upload_sessions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "upload_sessions_file_id_key" ON "upload_sessions"("file_id");
CREATE INDEX "upload_sessions_project_id_status_idx" ON "upload_sessions"("project_id", "status");
CREATE INDEX "upload_sessions_status_expires_at_idx" ON "upload_sessions"("status", "expires_at");

CREATE TABLE "upload_parts" (
  "session_id" UUID NOT NULL,
  "number" INTEGER NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "sha256" VARCHAR(64) NOT NULL,
  CONSTRAINT "upload_parts_pkey" PRIMARY KEY ("session_id", "number"),
  CONSTRAINT "upload_parts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "upload_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
