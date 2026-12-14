/**
 * Inline Scripture Popovers (Offline-First Pastoral Verse Bank)
 * Automatically turns Bible citations inside lesson bodies into tap-friendly
 * buttons that open a high-contrast Scripture popover without leaving the lesson.
 */
(function () {
  'use strict';

  const VERSE_BANK = {
    '2 timothy 2:15': 'Do your best to present yourself to God as one approved, a worker who has no need to be ashamed, rightly handling the word of truth.',
    '2 tim 2:15': 'Do your best to present yourself to God as one approved, a worker who has no need to be ashamed, rightly handling the word of truth.',
    '2 timothy 3:16-17': 'All Scripture is breathed out by God and profitable for teaching, for reproof, for correction, and for training in righteousness, that the man of God may be complete, equipped for every good work.',
    '2 timothy 4:2': 'Preach the word; be ready in season and out of season; reprove, rebuke, and exhort, with complete patience and teaching.',
    '1 timothy 3:1-7': 'The saying is trustworthy: If anyone aspires to the office of overseer, he desires a noble task. Therefore an overseer must be above reproach, the husband of one wife, sober-minded, self-controlled, respectable, hospitable, able to teach...',
    '1 timothy 4:16': 'Keep a close watch on yourself and on the teaching. Persist in this, for by so doing you will save both yourself and your hearers.',
    'titus 1:5-9': 'Appoint elders in every town as I directed you—if anyone is above reproach... He must hold firm to the trustworthy word as taught, so that he may be able to give instruction in sound doctrine and also to rebuke those who contradict it.',
    '1 corinthians 15:1-4': 'Now I would remind you, brothers, of the gospel I preached to you, which you received, in which you stand, and by which you are being saved... that Christ died for our sins in accordance with the Scriptures, that he was buried, that he was raised on the third day in accordance with the Scriptures.',
    'galatians 1:6-9': 'I am astonished that you are so quickly deserting him who called you in the grace of Christ and are turning to a different gospel—not that there is another one, but there are some who trouble you and want to distort the gospel of Christ.',
    'galatians 1:8': 'But even if we or an angel from heaven should preach to you a gospel contrary to the one we preached to you, let him be accursed.',
    'ephesians 2:8-9': 'For by grace you have been saved through faith. And this is not your own doing; it is the gift of God, not a result of works, so that no one may boast.',
    'ephesians 4:11-16': 'And he gave the apostles, the prophets, the evangelists, the shepherds and teachers, to equip the saints for the work of ministry, for building up the body of Christ...',
    'acts 20:28': 'Pay careful attention to yourselves and to all the flock, in which the Holy Spirit has made you overseers, to care for the church of God, which he obtained with his own blood.',
    '1 peter 5:1-4': 'Shepherd the flock of God that is among you, exercising oversight, not under compulsion, but willingly, as God would have you; not for shameful gain, but eagerly; not domineering over those in your charge, but being examples to the flock.',
    'matthew 28:18-20': 'Go therefore and make disciples of all nations, baptizing them in the name of the Father and of the Son and of the Holy Spirit, teaching them to observe all that I have commanded you. And behold, I am with you always, to the end of the age.',
    'matthew 28:19-20': 'Go therefore and make disciples of all nations, baptizing them in the name of the Father and of the Son and of the Holy Spirit, teaching them to observe all that I have commanded you.',
    'john 3:16': 'For God so loved the world, that he gave his only Son, that whoever believes in him should not perish but have eternal life.',
    'romans 1:16': 'For I am not ashamed of the gospel, for it is the power of God for salvation to everyone who believes, to the Jew first and also to the Greek.',
    'romans 12:1-2': 'I appeal to you therefore, brothers, by the mercies of God, to present your bodies as a living sacrifice, holy and acceptable to God, which is your spiritual worship. Do not be conformed to this world, but be transformed by the renewal of your mind...',
    'psalm 23:1-4': 'The LORD is my shepherd; I shall not want. He makes me lie down in green pastures. He leads me beside still waters. He restores my soul.',
    'psalm 119:105': 'Your word is a lamp to my feet and a light to my path.',
    'hebrews 13:17': 'Obey your leaders and submit to them, for they are keeping watch over your souls, as those who will have to give an account.',
    'james 3:1': 'Not many of you should become teachers, my brothers, for you know that we who teach will be judged with greater strictness.',
    'jude 1:3': 'I found it necessary to write appealing to you to contend for the faith that was once for all delivered to the saints.',
    'jude 3': 'I found it necessary to write appealing to you to contend for the faith that was once for all delivered to the saints.'
  };

  const BOOK_NAMES = [
    'Genesis', 'Exodus', 'Leviticus', 'Numbers', 'Deuteronomy', 'Joshua', 'Judges', 'Ruth',
    '1 Samuel', '2 Samuel', '1 Kings', '2 Kings', 'Nehemiah', 'Esther', 'Job', 'Psalms?',
    'Proverbs', 'Ecclesiastes', 'Isaiah', 'Jeremiah', 'Ezekiel', 'Daniel', 'Hosea', 'Joel',
    'Amos', 'Jonah', 'Micah', 'Habakkuk', 'Zechariah', 'Malachi', 'Matthew', 'Mark', 'Luke',
    'John', 'Acts', 'Romans', '1 Corinthians', '2 Corinthians', 'Galatians', 'Ephesians',
    'Philippians', 'Colossians', '1 Thessalonians', '2 Thessalonians', '1 Timothy', '2 Timothy',
    '2 Tim', '1 Tim', 'Titus', 'Philemon', 'Hebrews', 'James', '1 Peter', '2 Peter',
    '1 John', '2 John', '3 John', 'Jude', 'Revelation'
  ];

  const REF_REGEX = new RegExp(`\\b(${BOOK_NAMES.join('|')})\\s+(\\d{1,3}:\\d{1,3}(?:[-–]\\d{1,3})?)\\b`, 'g');

  function ensureDialog() {
    let dialog = document.getElementById('scripturePopoverDialog');
    if (dialog) return dialog;

    dialog = document.createElement('div');
    dialog.id = 'scripturePopoverDialog';
    dialog.className = 'scripture-popover-backdrop';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'scripturePopoverTitle');
    dialog.hidden = true;
    dialog.innerHTML = `
      <div class="scripture-popover-card">
        <div class="scripture-popover-head">
          <h3 id="scripturePopoverTitle">Scripture Reference</h3>
          <button type="button" class="ext-modal-close" id="btnCloseScripturePopover" aria-label="Close scripture popup">&times;</button>
        </div>
        <blockquote class="scripture-popover-verse" id="scripturePopoverBody"></blockquote>
        <div class="scripture-popover-actions">
          <a href="#" target="_blank" rel="noopener noreferrer" class="btn btn-outline btn-sm" id="scriptureExternalLink">Read Full Chapter &nearr;</a>
          <button type="button" class="btn btn-primary btn-sm" id="btnDoneScripturePopover">Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(dialog);

    const close = () => { dialog.hidden = true; };
    dialog.querySelector('#btnCloseScripturePopover').addEventListener('click', close);
    dialog.querySelector('#btnDoneScripturePopover').addEventListener('click', close);
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !dialog.hidden) close();
    });
    return dialog;
  }

  function lookupVerseText(ref) {
    const norm = String(ref || '').trim().toLowerCase().replace(/–/g, '-');
    if (VERSE_BANK[norm]) return VERSE_BANK[norm];
    const baseMatch = norm.match(/^(.+:\d+)/);
    if (baseMatch && VERSE_BANK[baseMatch[1]]) return VERSE_BANK[baseMatch[1]];
    return null;
  }

  function openScripturePopover(ref) {
    const dialog = ensureDialog();
    const titleEl = document.getElementById('scripturePopoverTitle');
    const bodyEl = document.getElementById('scripturePopoverBody');
    const linkEl = document.getElementById('scriptureExternalLink');
    const text = lookupVerseText(ref);

    if (titleEl) titleEl.textContent = `📖 ${ref}`;
    if (bodyEl) {
      bodyEl.textContent = text
        ? `"${text}"`
        : `Open your Bible to ${ref} and meditate on this passage in its context before applying it to your sermon or church ministry.`;
    }
    if (linkEl) {
      linkEl.href = `https://www.biblegateway.com/passage/?search=${encodeURIComponent(ref)}&version=ESV`;
    }
    dialog.hidden = false;
  }

  function enhanceScriptureReferences(container) {
    if (!container) return;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !REF_REGEX.test(node.nodeValue)) {
          REF_REGEX.lastIndex = 0;
          return NodeFilter.FILTER_REJECT;
        }
        REF_REGEX.lastIndex = 0;
        const p = node.parentElement;
        if (!p || p.closest('button, a, textarea, input, select, script, style, .scripture-ref-chip, .quiz-question-card')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const textNodes = [];
    let cur;
    while ((cur = walker.nextNode())) textNodes.push(cur);

    textNodes.forEach(node => {
      const text = node.nodeValue;
      REF_REGEX.lastIndex = 0;
      let lastIdx = 0;
      let match;
      const frag = document.createDocumentFragment();
      while ((match = REF_REGEX.exec(text)) !== null) {
        if (match.index > lastIdx) {
          frag.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
        }
        const fullRef = match[0];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'scripture-ref-chip';
        btn.textContent = fullRef;
        btn.setAttribute('aria-label', `Read ${fullRef}`);
        btn.addEventListener('click', () => openScripturePopover(fullRef));
        frag.appendChild(btn);
        lastIdx = match.index + fullRef.length;
      }
      if (lastIdx < text.length) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx)));
      }
      if (node.parentNode) {
        node.parentNode.replaceChild(frag, node);
      }
    });
  }

  window.enhanceScriptureReferences = enhanceScriptureReferences;
  window.openScripturePopover = openScripturePopover;

  document.addEventListener('DOMContentLoaded', () => {
    const bodyEl = document.getElementById('topicBodyContent');
    if (bodyEl) enhanceScriptureReferences(bodyEl);
  });
})();
