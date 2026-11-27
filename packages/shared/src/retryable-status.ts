/** Statuses a client retries. The title route answers a busy git lock with 425 so it lands here. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}
