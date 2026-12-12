/** Stable client-visible codes; never expose raw worker exceptions to API callers. */
export function uploadFinalizeFailureCode(error: Error): string {
  switch (error.message) {
    case 'Malware scan input exceeds configured size':
      return 'SCAN_SIZE_LIMIT_EXCEEDED';
    case 'Malware scanner timed out':
      return 'SCAN_TIMEOUT';
    case 'Malware scanner disconnected':
    case 'Malware scanner returned an invalid verdict':
      return 'SCANNER_UNAVAILABLE';
    default:
      break;
  }

  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return 'TEMPORARY_FILE_MISSING';
  if (code === 'ENOSPC') return 'STORAGE_OUT_OF_SPACE';
  if (code === 'EACCES' || code === 'EROFS') return 'STORAGE_UNAVAILABLE';
  return 'FINALIZER_FAILED';
}
