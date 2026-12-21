// Only player URLs constructed by the note and message parsers can be embedded.
export function isMusicEmbedUrl(url: string): boolean {
  return /^https:\/\/embed\.tidal\.com\/(?:tracks|albums|videos|playlists)\/[a-z0-9-]+$/i.test(url)
    || /^https:\/\/open\.spotify\.com\/embed\/(?:track|album|playlist|artist|show|episode)\/[a-z0-9]+$/i.test(url);
}
