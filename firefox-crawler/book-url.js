function crawlerBookUrl(value) {
  const match = /^https?:\/\/(?:www\.)?alicesw\.com(\/[^?#]*)(?:[?#].*)?$/i.exec(value);
  if (!match) return null;
  const path = match[1];
  const supported = /^\/(?:book\/[0-9]+\/[a-zA-Z0-9]+\.html|novel\/[0-9]+\.html|other\/chapters\/id\/[0-9]+\.html|(?:books|read)\/[0-9]+\/?)$/;
  return supported.test(path) ? `https://www.alicesw.com${path.replace(/\/$/, '')}` : null;
}
