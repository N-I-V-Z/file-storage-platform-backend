export interface ReadyFile {
  id: string;
  projectId: string;
  folderId: string | null;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  status: 'ready';
  createdAt: Date;
}
