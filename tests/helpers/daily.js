// Day files shaped like the ones engine/scheduler.js (syncDailyFiles) writes, for the daily tests.
// The questions and answers are made up.

const prompt = (day, i) => ({ id: `q-${day}-${i + 1}`, q: `Made-up question ${i + 1} for ${day}?`, t: ['alpha|a', 'beta', 'gamma', 'delta'], src: 'database' });

// answers: whether the file says it has them; withT: whether its prompts list them (normally the same).
export function dayText(day, { answers = false, withT = answers, count = 7, extra = {}, edit } = {}) {
  let prompts = Array.from({ length: count }, (_, i) => prompt(day, i));
  if (!withT) prompts = prompts.map(({ id, q, src }) => ({ id, q, src }));
  const file = { date: day, generated: `${day}T07:00:00.000Z`, prompts, answers, ...extra };
  edit?.(file);
  return JSON.stringify(file) + '\n';
}
