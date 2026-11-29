/**
 * The single Gemini client. Constructed lazily so the server still boots and
 * serves /route and the local-matcher path when no API key is present.
 */
import { GoogleGenAI } from '@google/genai';
import { config, assertGeminiKey } from '../config.js';

let client = null;

export function gemini() {
  if (!client) {
    client = new GoogleGenAI({
      apiKey: assertGeminiKey(),
      httpOptions: {
        apiVersion: 'v1beta',

        /**
         * A rider is waiting at 50 km/h. Nothing here may take longer than
         * they can usefully wait, and the SDK's defaults assume a patient
         * caller: 5 attempts, exponential backoff, up to 60s between tries.
         *
         * Measured on a rate-limited key: a single /confirm took 33 SECONDS
         * against a 4.5s client deadline. The rider had long since given up,
         * the answer arrived for nobody, and the retries spent more of the
         * quota that had just run out.
         */
        timeout: 6000,
        retryOptions: {
          attempts: 2,
          initialDelay: 0.25,
          maxDelay: 1,
          /**
           * 429 is deliberately NOT in this list, though the SDK's default
           * set includes it.
           *
           * A rate limit on the free tier is a DAILY cap - the error says
           * "retry in 11h". No amount of backing off inside one turn will
           * clear it, so every retry is time the rider spends waiting for a
           * failure we could have reported immediately. Failing fast lets the
           * app degrade to the local matcher, which is the whole point of
           * having one.
           */
          httpStatusCodes: [408, 500, 502, 503, 504],
        },
      },
    });
  }
  return client;
}

export const models = config.gemini;

/**
 * A hard ceiling on any model call, enforced here rather than hoped for.
 *
 * The SDK retries a 429 on its own - five attempts, exponential backoff, up
 * to 60s apart - and the `retryOptions` above, which should switch that off,
 * are NOT honoured for `interactions.create` in this version: a rate-limited
 * call still takes 33 seconds, measured. They are left in place because they
 * are correct and cost nothing if a later version starts respecting them.
 *
 * This is the part that actually holds. The rider's deadline is a few
 * seconds; beyond that the answer is worthless whatever it says, because they
 * have passed the junction. Racing a timer does not cancel the request - the
 * stray call finishes unseen - but it does mean nothing downstream waits on
 * it, and the app can fall back to the local matcher while the fallback is
 * still useful.
 */
export function withDeadline(promise, ms, label) {
  // Losing the race leaves a rejection nobody is waiting for, which would
  // take the server down a few seconds after we had already recovered. It is
  // also the ONLY place the truth eventually shows up: the deadline fires at
  // 4s with "exceeded 4000ms", while the real reason - a daily quota with
  // hours left on it - arrives half a minute later, long after we gave up.
  // Catching it here turns that late answer into something useful.
  promise.catch((e) => noteModelError(e));

  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(`${label} exceeded ${ms}ms`), { code: 'DEADLINE', status: 504 })),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The free tier's daily cap, once we know we have hit it.
 *
 * A 429 here is not congestion - it is "you have used your 500 requests for
 * today, come back in eleven hours". Every call made after that one is
 * guaranteed to fail, and with the SDK retrying internally each costs the
 * rider the full deadline before failing. Four seconds of silence per
 * question, all day, for an answer that was never coming.
 *
 * So the first 429 closes the door until the time the API itself names, and
 * every call until then fails instantly with the real reason instead. The
 * local matcher still answers most questions, which is exactly the degraded
 * mode this app is built to have.
 */
const quota = { until: 0, reason: null };

/** Longest we will trust a retry hint, in case one comes back absurd. */
const MAX_QUOTA_BLOCK_MS = 12 * 60 * 60 * 1000;

function noteModelError(e) {
  const status = e?.status ?? e?.code;
  if (status !== 429) return;

  const msg = String(e?.message || e);
  // "Please retry in 11h1m34s" - the API tells us, so use its number rather
  // than inventing one.
  const m = /retry in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(msg);
  const hinted = m
    ? ((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0)) * 1000
    : 0;
  const wait = Math.min(MAX_QUOTA_BLOCK_MS, Math.max(60_000, hinted));
  quota.until = Date.now() + wait;
  quota.reason = msg.slice(0, 200);
}

/**
 * Throw immediately if the quota is known to be spent.
 *
 * Called before every model request. The error carries the API's own wording,
 * so the rider's banner and the eval report both say "rate limit, retry in
 * 11h" rather than "exceeded 4000ms", which is true but useless.
 */
export function assertQuotaOpen() {
  if (Date.now() >= quota.until) return;
  throw Object.assign(new Error(quota.reason || 'Rate limit exceeded'), {
    status: 429,
    code: 'QUOTA_BLOCKED',
  });
}

/** For /health, so the state is visible without reading logs. */
export const quotaState = () => ({
  blocked: Date.now() < quota.until,
  until: quota.until || null,
  reason: quota.reason,
});

/** The rider is waiting on this one, mid-sentence. */
export const CONFIRM_MODEL_DEADLINE_MS = 4000;
/** One junction's worth of patience for routing a question to a tool. */
export const INTENT_MODEL_DEADLINE_MS = 5000;
