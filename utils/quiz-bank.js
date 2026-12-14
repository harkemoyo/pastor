const crypto = require('crypto');

/**
 * Deterministic Fisher-Yates subset selection for randomized Question Banks.
 * Same (username, courseId, moduleId, topicId, attemptNumber) always produces
 * the same drawn questions on page refresh, while each new attempt draws a
 * fresh subset without leaking answer keys to the browser.
 */
function selectQuizQuestions(questions, drawCount = 0, seedString = '') {
  if (!Array.isArray(questions) || questions.length === 0) return [];
  const total = questions.length;
  const count = Number(drawCount) || 0;

  if (count <= 0 || count >= total) {
    return questions.map((q, idx) => ({
      ...q,
      qNum: idx + 1
    }));
  }

  const pool = questions.map(q => ({ ...q }));
  for (let i = pool.length - 1; i > 0; i--) {
    const hash = crypto
      .createHash('sha256')
      .update(`${seedString}|${i}`)
      .digest();
    const randInt = hash.readUInt32BE(0);
    const j = randInt % (i + 1);
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }

  return pool.slice(0, count).map((q, idx) => ({
    ...q,
    qNum: idx + 1
  }));
}

function buildQuizAttemptSeed({ username = 'guest', courseId, moduleId, topicId, attemptNumber = 1 }) {
  return [
    String(username || 'guest').trim().toLowerCase(),
    Number(courseId) || 0,
    Number(moduleId) || 0,
    String(topicId || ''),
    `attempt:${Number(attemptNumber) || 1}`
  ].join('|');
}

module.exports = {
  selectQuizQuestions,
  buildQuizAttemptSeed
};
