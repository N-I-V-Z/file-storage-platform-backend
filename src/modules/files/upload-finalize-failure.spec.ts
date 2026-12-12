import { uploadFinalizeFailureCode } from './upload-finalize-failure.js';

it.each([
  ['Malware scan input exceeds configured size', 'SCAN_SIZE_LIMIT_EXCEEDED'],
  ['Malware scanner timed out', 'SCAN_TIMEOUT'],
  ['Malware scanner disconnected', 'SCANNER_UNAVAILABLE'],
  ['Malware scanner returned an invalid verdict', 'SCANNER_UNAVAILABLE'],
  ['Unexpected library error', 'FINALIZER_FAILED'],
])('maps %s to %s', (message, code) => {
  expect(uploadFinalizeFailureCode(new Error(message))).toBe(code);
});

it('maps storage errors without exposing paths', () => {
  const error = new Error(
    'EACCES /private/storage/file',
  ) as NodeJS.ErrnoException;
  error.code = 'EACCES';
  expect(uploadFinalizeFailureCode(error)).toBe('STORAGE_UNAVAILABLE');
  error.code = 'ENOENT';
  expect(uploadFinalizeFailureCode(error)).toBe('TEMPORARY_FILE_MISSING');
});
