// Self-contained so Playwright can serialize this function into the browser.
export function unmutedAudioForIdentity(
  elements: HTMLAudioElement[],
  identity: string,
): Array<{ participantSid: string; trackId: string }> {
  return elements.flatMap((audio) => {
    if (audio.dataset['participantIdentity'] !== identity) return [];
    if (!(audio.srcObject instanceof MediaStream)) return [];
    return audio.srcObject
      .getAudioTracks()
      .filter((track) => track.readyState === 'live' && track.enabled && !track.muted)
      .map((track) => ({ participantSid: audio.dataset['avRemote'] ?? '', trackId: track.id }));
  });
}
