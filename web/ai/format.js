export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function externalLink(label, address) {
  try {
    const url = new URL(address);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      const link = element('a', label);
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return link;
    }
  } catch {
    return document.createTextNode(label);
  }
  return document.createTextNode(label);
}

function appendInline(parent, text, sources) {
  let offset = 0;
  for (const match of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\[(\d{1,2})\]/gi)) {
    parent.append(text.slice(offset, match.index));
    if (match[1]) parent.append(element('code', match[1]));
    else if (match[2]) parent.append(element('strong', match[2]));
    else if (match[3]) parent.append(externalLink(match[3], match[4]));
    else {
      const source = sources[Number(match[5]) - 1];
      parent.append(source ? externalLink(match[0], source.url) : match[0]);
    }
    offset = match.index + match[0].length;
  }
  parent.append(text.slice(offset));
}

export function formatAnswer(value, sources = []) {
  const fragment = document.createDocumentFragment();
  const lines = value.replace(/\r\n/g, '\n').split('\n');
  let paragraph;
  let list;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const item = /^([-+*]|\d+\.)\s+(.+)$/.exec(line);
    if (line.startsWith('```')) {
      const code = [];
      while (++index < lines.length && !lines[index].startsWith('```')) code.push(lines[index]);
      const block = element('pre');
      block.append(element('code', code.join('\n')));
      fragment.append(block);
    } else if (heading || /^>\s?/.test(line)) {
      const block = element(heading ? (heading[1].length <= 2 ? 'h3' : 'h4') : 'blockquote');
      appendInline(block, heading?.[2] ?? line.replace(/^>\s?/, ''), sources);
      fragment.append(block);
    } else if (item) {
      const tag = /^\d/.test(item[1]) ? 'OL' : 'UL';
      if (list?.tagName !== tag) {
        list = element(tag.toLowerCase());
        fragment.append(list);
      }
      const listItem = element('li');
      appendInline(listItem, item[2], sources);
      list.append(listItem);
      paragraph = null;
      continue;
    } else if (line.trim()) {
      if (!paragraph) {
        paragraph = element('p');
        fragment.append(paragraph);
      } else {
        paragraph.append('\n');
      }
      appendInline(paragraph, line, sources);
      list = null;
      continue;
    }
    paragraph = null;
    list = null;
  }
  return fragment;
}
