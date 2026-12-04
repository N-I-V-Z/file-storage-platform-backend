export const API_KEY_SCOPES = [
  'projects:read',
  'files:read',
  'files:write',
  'files:delete',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
