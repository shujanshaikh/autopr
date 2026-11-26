export function formatRunDuration(durationSeconds: number) {
  const rounded = Math.max(0, Math.round(durationSeconds));
  return rounded < 60
    ? `${rounded}s`
    : `${Math.floor(rounded / 60)}m ${rounded % 60}s`;
}

export function formatRecordingDuration(durationSeconds: number | undefined) {
  if (durationSeconds === undefined) return null;
  const totalSeconds = Math.max(1, Math.round(durationSeconds));
  return totalSeconds < 60
    ? `${totalSeconds}s`
    : `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`;
}
