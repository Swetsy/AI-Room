// When a job with a set time should run.
const two = (n) => String(n).padStart(2, '0');
export const clockNow = (d = new Date()) => ({ day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, time: `${two(d.getHours())}:${two(d.getMinutes())}`, minutes: d.getHours() * 60 + d.getMinutes() });
/** 'run', 'skip' (today's time was missed by more than three hours) or null (not now). */
export function due(job, now = clockNow()) {
  if (!job.time || job.last === now.day || now.time < job.time) return null;
  const [h, m] = job.time.split(':').map(Number);
  return now.minutes - (h * 60 + m) <= 180 ? 'run' : 'skip';
}
