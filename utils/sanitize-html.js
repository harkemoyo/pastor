/**
 * Strict Allowlist HTML Sanitizer (Zero External Dependencies)
 * Protects lesson content & library study guides against Stored XSS while
 * preserving pastoral rich-text formatting (headings, lists, tables, links, images).
 */

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'strong', 'b', 'em', 'i', 'u', 's', 'small', 'sub', 'sup', 'mark',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code',
  'div', 'span', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img'
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

const DANGEROUS_BLOCK_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math',
  'noscript', 'template', 'form', 'textarea', 'select', 'button', 'title'
];

function escapeAttrValue(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isSafeHref(raw) {
  const val = String(raw || '').replace(/[\u0000-\u0020]+/g, '').trim();
  if (!val) return false;
  if (val.startsWith('/') || val.startsWith('#')) return !val.startsWith('//');
  return /^(https?:|mailto:|tel:)/i.test(val);
}

function isSafeImgSrc(raw) {
  const val = String(raw || '').replace(/[\u0000-\u0020]+/g, '').trim();
  if (!val) return false;
  if (val.startsWith('/') && !val.startsWith('//')) return true;
  if (/^https?:\/\//i.test(val)) return true;
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(val);
}

function sanitizeAttributes(tagName, attrString) {
  if (!attrString || !attrString.trim()) return '';
  const kept = [];
  let hasTargetBlank = false;
  let hasRel = false;

  const attrRegex = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = attrRegex.exec(attrString)) !== null) {
    const name = String(m[1] || '').toLowerCase();
    const rawVal = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));

    // Never allow event handlers, inline style, or dangerous attributes
    if (!name || name.startsWith('on') || name === 'style' || name === 'srcdoc' || name === 'formaction') {
      continue;
    }

    if (tagName === 'a') {
      if (name === 'href' && isSafeHref(rawVal)) {
        kept.push(`href="${escapeAttrValue(rawVal.trim())}"`);
      } else if (name === 'target' && rawVal === '_blank') {
        hasTargetBlank = true;
        kept.push('target="_blank"');
      } else if (name === 'rel') {
        hasRel = true;
        kept.push('rel="noopener noreferrer"');
      } else if (name === 'title' || name === 'class') {
        kept.push(`${name}="${escapeAttrValue(rawVal)}"`);
      }
      continue;
    }

    if (tagName === 'img') {
      if (name === 'src' && isSafeImgSrc(rawVal)) {
        kept.push(`src="${escapeAttrValue(rawVal.trim())}"`);
      } else if (name === 'alt' || name === 'title' || name === 'class') {
        kept.push(`${name}="${escapeAttrValue(rawVal)}"`);
      } else if ((name === 'width' || name === 'height') && /^\d{1,4}$/.test(rawVal.trim())) {
        kept.push(`${name}="${rawVal.trim()}"`);
      } else if (name === 'loading' && (rawVal === 'lazy' || rawVal === 'eager')) {
        kept.push(`loading="${rawVal}"`);
      }
      continue;
    }

    if ((tagName === 'td' || tagName === 'th') && (name === 'colspan' || name === 'rowspan')) {
      if (/^\d{1,2}$/.test(rawVal.trim())) {
        kept.push(`${name}="${rawVal.trim()}"`);
      }
      continue;
    }

    if (name === 'class' || name === 'title' || name === 'id') {
      kept.push(`${name}="${escapeAttrValue(rawVal)}"`);
    }
  }

  if (tagName === 'a' && hasTargetBlank && !hasRel) {
    kept.push('rel="noopener noreferrer"');
  }

  return kept.length > 0 ? ' ' + kept.join(' ') : '';
}

function sanitizeRichHtml(html) {
  if (!html || typeof html !== 'string') return '';
  let out = String(html);

  // 1. Remove HTML comments
  out = out.replace(/<!--[\s\S]*?-->/g, '');

  // 2. Remove dangerous block elements and their inner contents
  for (const tag of DANGEROUS_BLOCK_TAGS) {
    const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
    const standalone = new RegExp(`<\\/?${tag}\\b[^>]*>`, 'gi');
    out = out.replace(paired, '').replace(standalone, '');
  }

  // 3. Filter remaining tags through strict allowlist
  out = out.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g, (_full, closingSlash, rawTag, rawAttrs) => {
    const tag = String(rawTag || '').toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      return '';
    }
    if (closingSlash) {
      return VOID_TAGS.has(tag) ? '' : `</${tag}>`;
    }
    const cleanAttrs = sanitizeAttributes(tag, rawAttrs);
    return `<${tag}${cleanAttrs}>`;
  });

  return out;
}

module.exports = {
  sanitizeRichHtml
};
